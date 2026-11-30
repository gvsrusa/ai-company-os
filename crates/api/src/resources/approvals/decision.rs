use super::*;
use crate::resources::{TenantScope, merge_mode, releases};
use chrono::{DateTime, SecondsFormat, Utc};
use sqlx::Row;

pub(super) async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    decide(&app, &id, &key, req)
        .await
        .map(write::versioned)
        .unwrap_or_else(|e| e.response(&id))
}
pub(super) fn roles(role: &str) -> &'static [&'static str] {
    match role {
        "owner" => &["owner"],
        "admin" => &["owner", "admin"],
        "member" => &["owner", "admin", "member"],
        _ => &[],
    }
}
pub(super) async fn expire(
    ctx: &mut TenantScope,
    id: &RequestId,
    key: &str,
    at: &str,
) -> Result<Problem, Problem> {
    sqlx::query("UPDATE approval_requests SET status='expired' WHERE id=$1::text::uuid")
        .bind(key)
        .execute(&mut *ctx.tx)
        .await?;
    create::record(
        ctx,
        id,
        key,
        "approval_request.expired",
        "ApprovalExpired",
        json!({"expiresAt":at}),
    )
    .await?;
    Ok(Problem::LifecycleConflict(format!(
        "This request expired at {at}. Raise a new one."
    )))
}
async fn decide(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Value, Problem> {
    let mut ctx = scope(app, req.headers(), None, "approval.decide").await?;
    let key = uuid_param("requestId", key)?;
    let expected = write::expected(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    input::choice(
        "decision",
        obj.get("decision"),
        &["approve", "reject"],
        &mut errors,
    );
    let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
    input::check_keys(obj, &["decision", "reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let approve = obj["decision"] == "approve";
    let r = locked(&mut ctx, &key).await?;
    if i64::from(r.try_get::<i32, _>("version")?) != expected {
        return Err(Problem::PreconditionFailed(
            "If-Match does not match the current version.",
            None,
        ));
    }
    let status: &str = r.try_get("status")?;
    if status != "pending" {
        return Err(Problem::LifecycleConflict(format!(
            "This request is {status}; only a pending request can be decided."
        )));
    }
    let expires: DateTime<Utc> = r.try_get("expires_at")?;
    let at = expires.to_rfc3339_opts(SecondsFormat::Millis, true);
    if expires.timestamp_millis() <= Utc::now().timestamp_millis() {
        let err = expire(&mut ctx, id, &key, &at).await?;
        ctx.tx.commit().await?;
        return Err(err);
    }
    let company: &str = r.try_get("company_id")?;
    let action: &str = r.try_get("action")?;
    if !ACTIONS.contains(&action) {
        return Err(Problem::ValidationDetail(
            format!(
                "Action {} is not a gated action this platform can execute.",
                action.chars().take(64).collect::<String>()
            ),
            json!([issue(
                "action",
                &format!("must be one of {}", ACTIONS.join(", "))
            )]),
        ));
    }
    let policy = policies::views(&mut ctx.tx, company, &[action])
        .await?
        .pop()
        .ok_or(Problem::Internal)?;
    let version = policy["version"].as_i64().ok_or(Problem::Internal)? as i32;
    let required = policy["requiredApprovals"]
        .as_i64()
        .ok_or(Problem::Internal)? as i32;
    let role = policy["approverRole"].as_str().ok_or(Problem::Internal)?;
    let previous: i32 = r.try_get("policy_version")?;
    if previous != version
        || required != r.try_get::<i32, _>("required_approvals")?
        || role != r.try_get::<&str, _>("approver_role")?
    {
        rebaseline(&mut ctx, id, &key, &r, &policy).await?;
    }
    let eligible = roles(role);
    let requester: bool = r.try_get("requester")?;
    let starter: bool = r.try_get("starter")?;
    let sole=(requester||starter) && policy["allowSoleApprover"]==true && sqlx::query_scalar::<_,bool>("SELECT NOT EXISTS(SELECT 1 FROM memberships WHERE tenant_id=$1::text::uuid AND user_id<>$2::text::uuid AND state='active' AND role=ANY($3))").bind(&ctx.tenant).bind(&ctx.user).bind(eligible).fetch_one(&mut *ctx.tx).await?;
    if requester && !sole {
        return Err(Problem::ForbiddenDetail(
            "You raised this request; someone else must decide it.",
        ));
    }
    if starter && !sole {
        return Err(Problem::ForbiddenDetail(
            "You started the run that asked for this; someone else must decide it.",
        ));
    }
    if !eligible.contains(&ctx.role.as_str()) {
        return Err(Problem::ForbiddenMessage(format!(
            "This request must be decided by an {role} or higher."
        )));
    }
    let voted:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM approval_decisions WHERE request_id=$1::text::uuid AND actor_id=$2::text::uuid AND policy_version=$3)").bind(&key).bind(&ctx.user).bind(version).fetch_one(&mut *ctx.tx).await?;
    if voted {
        return Err(Problem::ResourceConflict(
            "You already decided this request.",
        ));
    }
    if approve {
        let target: Value =
            serde_json::from_str(r.try_get("target")?).map_err(|_| Problem::Internal)?;
        match action {
            "pull_request.merge" => merge_mode::verify_approval(&mut ctx.tx, &target).await?,
            "deployment.promote" => releases::verify_approval(&mut ctx.tx, &target).await?,
            _ => {}
        }
    }
    let vote = if approve { "approved" } else { "rejected" };
    sqlx::query("INSERT INTO approval_decisions (tenant_id,company_id,request_id,actor_id,decision,reason,policy_version,sole_approver) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8)").bind(&ctx.tenant).bind(company).bind(&key).bind(&ctx.user).bind(vote).bind(reason).bind(version).bind(sole).execute(&mut *ctx.tx).await?;
    let count = if approve {
        sqlx::query_scalar::<_,i64>("SELECT count(DISTINCT d.actor_id) FROM approval_decisions d JOIN memberships m ON m.tenant_id=d.tenant_id AND m.user_id=d.actor_id
        WHERE d.request_id=$1::text::uuid AND d.policy_version=$2 AND d.decision='approved' AND m.state='active' AND m.role=ANY($3)").bind(&key).bind(version).bind(eligible).fetch_one(&mut *ctx.tx).await?
    } else {
        0
    };
    let new_status = if !approve {
        "rejected"
    } else if count >= i64::from(required) {
        "approved"
    } else {
        "pending"
    };
    if new_status != status {
        sqlx::query("UPDATE approval_requests SET status=$2 WHERE id=$1::text::uuid")
            .bind(&key)
            .bind(new_status)
            .execute(&mut *ctx.tx)
            .await?;
    }
    create::record(&mut ctx,id,&key,&format!("approval_request.{vote}"),if approve{"ApprovalGranted"}else{"ApprovalRejected"},json!({"status":new_status,"approvals":count,"required":required,"policyVersion":version,"reason":reason,"soleApprover":sole})).await?;
    let dto = load(&mut ctx, None, Some(&key), None, Some(1), false)
        .await?
        .pop()
        .ok_or(Problem::Internal)?;
    ctx.tx.commit().await?;
    Ok(dto)
}

pub(super) async fn locked(
    ctx: &mut TenantScope,
    key: &str,
) -> Result<sqlx::postgres::PgRow, Problem> {
    sqlx::query("SELECT r.id::text,r.company_id::text,r.version,r.status,r.expires_at,r.action,r.policy_version,r.required_approvals,r.approver_role,
        r.target::text,r.target_digest,r.correlation_id::text,(r.requested_by_type='human' AND r.requested_by_id=$2::text::uuid) AS requester,
        EXISTS(SELECT 1 FROM agent_runs a WHERE a.id=r.run_id AND a.initiated_by=$2::text::uuid) AS starter
        FROM approval_requests r WHERE r.id=$1::text::uuid FOR UPDATE OF r NOWAIT")
        .bind(key).bind(&ctx.user).fetch_optional(&mut *ctx.tx).await.map_err(|e|{
            if e.as_database_error().and_then(|e|e.code()).as_deref()==Some("55P03"){Problem::ResourceConflict("Another decision or execution of this request is in progress. Try again shortly.")}else{e.into()}
        })?.ok_or(Problem::Missing)
}

pub(super) async fn rebaseline(
    ctx: &mut TenantScope,
    id: &RequestId,
    key: &str,
    row: &sqlx::postgres::PgRow,
    policy: &Value,
) -> Result<(), Problem> {
    let previous: i32 = row.try_get("policy_version")?;
    let status: &str = row.try_get("status")?;
    let version = policy["version"].as_i64().ok_or(Problem::Internal)? as i32;
    let required = policy["requiredApprovals"]
        .as_i64()
        .ok_or(Problem::Internal)? as i32;
    let role = policy["approverRole"].as_str().ok_or(Problem::Internal)?;
    let expires:DateTime<Utc>=sqlx::query_scalar("UPDATE approval_requests SET status='pending',policy_version=$2,required_approvals=$3,approver_role=$4 WHERE id=$1::text::uuid RETURNING expires_at").bind(key).bind(version).bind(required).bind(role).fetch_one(&mut *ctx.tx).await?;
    create::record(ctx,id,key,"approval_request.policy_changed","ApprovalPolicyReapplied",json!({"from":previous,"to":version,"previousStatus":status,"expiresAt":expires.to_rfc3339_opts(SecondsFormat::Millis,true)})).await?;
    Ok(())
}
