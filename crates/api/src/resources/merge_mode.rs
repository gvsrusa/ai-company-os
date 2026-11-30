mod target;
use super::{Tx, change::Change, input, scope, uuid_param, write};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::issue,
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use sqlx::Row;
use target::Target;

const STALE: Problem =
    Problem::PreconditionFailed("If-Match does not match the current version.", None);
pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/repositories/{repository_id}/merge-mode",
            get(read).put(update),
        )
        .route(
            "/v1/approval-requests/{request_id}/merge-completion",
            get(completion),
        )
}

async fn repository(tx: &mut Tx, key: &str) -> Result<String, Problem> {
    sqlx::query_scalar("SELECT company_id::text FROM repositories WHERE id=$1::text::uuid")
        .bind(key)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)
}
async fn view(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let row=sqlx::query(r#"SELECT mode,version,updated_by::text,to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated
        FROM repository_merge_modes WHERE repository_id=$1::text::uuid"#)
        .bind(key).fetch_optional(&mut **tx).await?;
    let (mode, version, user, updated) = match row.as_ref() {
        Some(row) => (
            row.try_get("mode")?,
            row.try_get::<i32, _>("version")?,
            Some(row.try_get::<&str, _>("updated_by")?),
            Some(row.try_get::<&str, _>("updated")?),
        ),
        None => ("direct", 0, None, None),
    };
    Ok(
        json!({"repositoryId":key,"mode":mode,"version":version,"updatedBy":user,"updatedAt":updated,"providerCiEnforcement":"unknown"}),
    )
}
async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    h: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &h, None, "catalog.read").await?;
        let key = uuid_param("repositoryId", &key)?;
        repository(&mut ctx.tx, &key).await?;
        let body = view(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok(write::versioned(body))
    }
    .await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}

async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    store(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn store(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let key = uuid_param("repositoryId", key)?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let mode = body.get("mode").and_then(Value::as_str);
    if !matches!(mode, Some("direct" | "external")) {
        errors.push(issue(
            "mode",
            r#"Invalid option: expected one of "direct"|"external""#,
        ));
    }
    input::check_keys(body, &["mode"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let expected = write::expected_or_zero(req.headers())?;
    let mode = mode.ok_or(Problem::Internal)?;
    let company = repository(&mut ctx.tx, &key).await?;
    // Match the existing executor's lock order. An in-flight merge holds the request row,
    // then the repository's shared advisory lock until it finishes contacting GitHub.
    let open=sqlx::query("SELECT id::text,target::text,target_digest,status FROM approval_requests
        WHERE action='pull_request.merge' AND status IN ('pending','approved') AND target->>'repositoryId'=$1 FOR UPDATE")
        .bind(&key).fetch_all(&mut *ctx.tx).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("merge_mode:{key}"))
        .execute(&mut *ctx.tx)
        .await?;
    let mut before = view(&mut ctx.tx, &key).await?;
    if before["version"].as_i64() != Some(expected) {
        return Err(STALE);
    }
    if before["mode"].as_str() == Some(mode) {
        before["invalidatedRequestIds"] = json!([]);
        ctx.tx.commit().await?;
        return Ok(write::versioned(before));
    }
    let change = if expected == 0 {
        sqlx::query("INSERT INTO repository_merge_modes (tenant_id,company_id,repository_id,mode,updated_by)
            VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::uuid)")
            .bind(&ctx.tenant).bind(company).bind(&key).bind(mode).bind(&ctx.user).execute(&mut *ctx.tx).await?
    } else {
        sqlx::query(
            "UPDATE repository_merge_modes SET mode=$2,updated_by=$3::text::uuid,updated_at=now()
            WHERE repository_id=$1::text::uuid AND version::bigint=$4",
        )
        .bind(&key)
        .bind(mode)
        .bind(&ctx.user)
        .bind(expected)
        .execute(&mut *ctx.tx)
        .await?
    };
    if change.rows_affected() != 1 {
        return Err(STALE);
    }
    let mut next = view(&mut ctx.tx, &key).await?;
    let version = next["version"].as_i64().ok_or(Problem::Internal)?;
    let destination = if mode == "external" {
        "on GitHub"
    } else {
        "through the platform"
    };
    let reason = format!(
        "The repository's merge mode changed: merges are now completed {destination} (version {version}). Raise a new request."
    );
    let mut invalidated = vec![];
    for row in open {
        let target: Value =
            serde_json::from_str(row.try_get("target")?).map_err(|_| Problem::Internal)?;
        if Target::parse(&target).is_some_and(|t| t.mode == mode && t.version == version) {
            continue;
        }
        let request: String = row.try_get("id")?;
        sqlx::query("UPDATE approval_requests SET status='revoked',revoked_by=$2::text::uuid,revoked_at=now(),revoke_reason=$3
            WHERE id=$1::text::uuid AND status IN ('pending','approved')")
            .bind(&request).bind(&ctx.user).bind(&reason).execute(&mut *ctx.tx).await?;
        Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&request,kind:"approval_request",version:1}
            .record(&mut ctx.tx,"approval_request.revoked","ApprovalRevoked",
                json!({"action":"pull_request.merge","previousStatus":row.try_get::<&str,_>("status")?,"reason":reason,
                    "targetDigest":row.try_get::<&str,_>("target_digest")?,"cause":"repository.merge_mode_updated"}),
                json!({"approvalRequestId":request,"cause":"merge_mode_changed"})).await?;
        invalidated.push(request);
    }
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"repository",version:1}
        .record(&mut ctx.tx,"repository.merge_mode_updated","RepositoryMergeModeUpdated",
            json!({"from":{"mode":before["mode"],"version":expected},"to":{"mode":mode,"version":version},"invalidatedRequestIds":invalidated}),
            json!({"repositoryId":key,"mode":mode,"version":version})).await?;
    ctx.tx.commit().await?;
    next["invalidatedRequestIds"] = json!(invalidated);
    Ok(write::versioned(next))
}

// The stored target allows names outside GitHub's registration syntax. Use encodeURIComponent
// for these historical values as the approval page does.
fn component(value: &str) -> String {
    use std::fmt::Write;
    let mut out = String::new();
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(char::from(b));
        } else {
            write!(out, "%{b:02X}").expect("String write");
        }
    }
    out
}

async fn completion(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    h: HeaderMap,
) -> Response {
    let result=async{
        let mut ctx=scope(&app,&h,None,"approval.read").await?;
        let key=uuid_param("requestId",&key)?;
        let row=sqlx::query("SELECT action,target::text FROM approval_requests WHERE id=$1::text::uuid")
            .bind(key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
        if row.try_get::<&str,_>("action")?!="pull_request.merge"{
            return Err(Problem::ResourceConflict("Only a pull request merge has a merge mode."));
        }
        let raw:Value=serde_json::from_str(row.try_get("target")?).map_err(|_|Problem::Internal)?;
        let t=Target::parse(&raw).ok_or(Problem::Internal)?;
        let current=view(&mut ctx.tx,t.repository).await?;
        let state=if current["mode"]==t.mode && current["version"]==t.version{"current"}else{"stale"};
        let runs=t.raw["requiredChecks"]["runs"].as_array().into_iter().flatten()
            .map(|r|json!({"name":r["name"],"appId":r["appId"],"checkRunId":r["checkRunId"]})).collect::<Vec<_>>();
        let body=json!({"pullRequestId":t.raw["pullRequestId"],"repositoryId":t.repository,"mode":t.mode,
            "boundVersion":t.version,"currentMode":current["mode"],"currentVersion":current["version"],"state":state,
            "owner":t.owner,"repo":t.repo,"number":t.number,"headSha":t.raw["headSha"],"baseBranch":t.raw["baseBranch"],
            "providerUrl":format!("https://github.com/{}/{}/pull/{}",component(t.owner),component(t.repo),t.number),
            "requiredChecks":runs,"providerCiEnforcement":"unknown"});
        ctx.tx.commit().await?;
        Ok(Entity(body).into_response())
    }.await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}

pub(super) async fn verify_approval(tx: &mut Tx, raw: &Value) -> Result<(), Problem> {
    let target = Target::parse(raw).ok_or(Problem::Internal)?;
    super::contract_evidence::verify_approval(tx, raw).await?;
    super::required_checks::verify_approval(tx, raw).await?;
    verify_current(tx, &target).await
}
pub(super) async fn execution_mode<'a>(tx: &mut Tx, raw: &'a Value) -> Result<&'a str, Problem> {
    let target = Target::parse(raw).ok_or(Problem::Internal)?;
    sqlx::query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))")
        .bind(format!("merge_mode:{}", target.repository))
        .execute(&mut **tx)
        .await?;
    verify_current(tx, &target).await?;
    Ok(target.mode)
}
async fn verify_current(tx: &mut Tx, target: &Target<'_>) -> Result<(), Problem> {
    let current = view(tx, target.repository).await?;
    if current["mode"] == target.mode && current["version"] == target.version {
        return Ok(());
    }
    let how = |mode: &str| {
        if mode == "external" {
            "on GitHub"
        } else {
            "through the platform"
        }
    };
    let message = if current["mode"] == target.mode {
        format!(
            "The merge mode of this repository was changed after this request was raised (version {} → {}). Raise a new request.",
            target.version, current["version"]
        )
    } else {
        format!(
            "This repository now completes merges {}, not {} as when this request was raised. Raise a new request.",
            how(current["mode"].as_str().ok_or(Problem::Internal)?),
            how(target.mode)
        )
    };
    Err(Problem::ApprovalConflict("merge_mode_changed", message))
}

pub(super) async fn merge_target(
    tx: &mut Tx,
    company: &str,
    key: &str,
    expected: Option<&str>,
) -> Result<Value, Problem> {
    let row=sqlx::query("SELECT p.id::text,p.repository_id::text,p.state,p.number,p.head_sha,p.base_branch,r.owner_name,r.repo_name FROM pull_requests p JOIN repositories r ON r.id=p.repository_id WHERE p.id=$1::text::uuid AND p.company_id=$2::text::uuid")
        .bind(key).bind(company).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
    let head: &str = row.try_get("head_sha")?;
    let number: i32 = row.try_get("number")?;
    let state: &str = row.try_get("state")?;
    if state != "open" {
        return Err(Problem::LifecycleConflict(format!(
            "Only an open pull request can be merged (#{number} is {state})."
        )));
    }
    if let Some(expected) = expected
        && head != expected
    {
        return Err(Problem::LifecycleConflict(format!(
            "Pull request #{number} was last read at {}, not {}. Refresh it and review the new head.",
            head.chars().take(12).collect::<String>(),
            &expected[..12]
        )));
    }
    let repository: &str = row.try_get("repository_id")?;
    let mut target = json!({"pullRequestId":row.try_get::<&str,_>("id")?,"repositoryId":repository,"owner":row.try_get::<&str,_>("owner_name")?,"repo":row.try_get::<&str,_>("repo_name")?,"number":number,"headSha":head,"baseBranch":row.try_get::<&str,_>("base_branch")?});
    if let Some(binding) = super::contract_evidence::binding(tx, key).await? {
        target["contractEvidence"] = binding;
    }
    if let Some(binding) = super::required_checks::binding(tx, &target).await? {
        target["requiredChecks"] = binding;
    }
    let mode = view(tx, repository).await?;
    if mode["version"] != 0 {
        target["mergeMode"] = json!({"mode":mode["mode"],"version":mode["version"]});
    }
    Target::parse(&target).ok_or(Problem::Internal)?;
    Ok(target)
}
