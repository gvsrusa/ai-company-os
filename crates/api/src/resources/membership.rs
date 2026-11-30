use super::{
    TenantScope, Tx,
    change::Change,
    input::{check_keys, invalid, object, text},
    people, scope, uuid_param,
    write::expected,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

const NO_PERSON: &str = "That person is not a member of this tenant.";
const SELF: &str = "You cannot suspend yourself. Another owner can suspend your membership.";
const NO_RECORD: &str =
    "This membership has no recorded suspension to end, so it cannot be reinstated here.";
const STALE: &str = "This membership changed since you opened it. Reload to see its current state.";
const MAX_REVIEWS: usize = 100;

#[derive(Clone, Copy)]
pub enum Transition {
    Suspend,
    Reinstate,
}

async fn person(tx: &mut Tx, target: &str) -> Result<Value, Problem> {
    people::list(tx, true, Some(target))
        .await?
        .pop()
        .ok_or(Problem::MissingDetail(NO_PERSON))
}

fn tagged(data: Value, version: &Value) -> Result<Response, Problem> {
    let version = version.as_i64().ok_or(Problem::Internal)?;
    Ok(([(header::ETAG, format!("\"{version}\""))], Entity(data)).into_response())
}

struct Items {
    items: Vec<Value>,
    truncated: bool,
}
async fn items(tx: &mut Tx, query: &'static str, target: &str) -> Result<Items, Problem> {
    let rows: Vec<String> = sqlx::query_scalar(query)
        .bind(target)
        .bind((MAX_REVIEWS + 1) as i64)
        .fetch_all(&mut **tx)
        .await?;
    let truncated = rows.len() > MAX_REVIEWS;
    let items = rows
        .iter()
        .take(MAX_REVIEWS)
        .map(|v| serde_json::from_str(v).map_err(|_| Problem::Internal))
        .collect::<Result<_, _>>()?;
    Ok(Items { items, truncated })
}
const REVIEWS: &str = "SELECT json_build_object('taskId',t.id,'title',t.title,'state',t.state,'companyId',c.id,'companyName',c.name)::text
    FROM tasks t JOIN companies c ON c.id=t.company_id
    WHERE t.reviewer_user_id=$1::text::uuid AND t.state NOT IN ('accepted','cancelled')
    ORDER BY t.updated_at DESC,t.id DESC LIMIT $2";
const PLANS: &str = "SELECT json_build_object('draftId',d.id,'objectiveId',o.id,'title','Task plan for '||o.title,
    'projectName',d.project_name,'companyId',c.id,'companyName',c.name,'heldAs',CASE WHEN a.assignee_id IS NULL THEN 'creator' ELSE 'assignee' END)::text
    FROM plan_drafts d JOIN objectives o ON o.tenant_id=d.tenant_id AND o.id=d.objective_id
    JOIN companies c ON c.tenant_id=d.tenant_id AND c.id=d.company_id LEFT JOIN LATERAL (
      SELECT x.assignee_id FROM plan_review_assignments x WHERE x.tenant_id=d.tenant_id AND x.draft_id=d.id ORDER BY x.revision DESC LIMIT 1) a ON true
    WHERE d.status='ready' AND coalesce(a.assignee_id,d.created_by)=$1::text::uuid
    ORDER BY d.created_at,d.id LIMIT $2";

async fn impact(
    app: &App,
    headers: &HeaderMap,
    tenant: &str,
    target: &str,
    action: Transition,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, Some(tenant), "member.suspend").await?;
    let target = uuid_param("userId", target)?;
    let member = person(&mut ctx.tx, &target).await?;
    let state = member["state"].as_str().ok_or(Problem::Internal)?;
    let reviews = items(&mut ctx.tx, REVIEWS, &target).await?;
    let plans = items(&mut ctx.tx, PLANS, &target).await?;
    let mut data = json!({"member":member,"namedReviews":reviews.items,"namedReviewsTruncated":reviews.truncated,"readyPlans":plans.items,"readyPlansTruncated":plans.truncated});
    let reason = match action {
        Transition::Suspend => {
            let reason = if ctx.user == target {
                Some(SELF.into())
            } else if state != "active" {
                Some(format!("This membership is {state}, not active."))
            } else {
                None
            };
            data["canSuspend"] = json!(reason.is_none());
            reason
        }
        Transition::Reinstate => {
            let role = member["role"].as_str().ok_or(Problem::Internal)?;
            let reason = if state != "suspended" {
                Some(format!("This membership is {state}, not suspended."))
            } else {
                let open:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM membership_suspensions s WHERE s.user_id=$1::text::uuid AND NOT EXISTS(SELECT 1 FROM membership_reinstatements r WHERE r.suspension_id=s.id AND r.tenant_id=s.tenant_id))")
                .bind(&target).fetch_one(&mut *ctx.tx).await?;
                (!open).then(|| NO_RECORD.to_string())
            };
            data["canReinstate"] = json!(reason.is_none());
            data["elevatedRole"] = json!(matches!(role, "owner" | "admin"));
            data["roleCanReview"] = json!(aicos_authz::can(role, "task.review"));
            data["roleCanApplyPlans"] = json!(aicos_authz::can(role, "task.write"));
            reason
        }
    };
    data["blockedReason"] = json!(reason);
    ctx.tx.commit().await?;
    tagged(data, &member["version"])
}

async fn apply(
    app: &App,
    req: Request,
    id: &RequestId,
    tenant: &str,
    target: &str,
    action: Transition,
) -> Result<Response, Problem> {
    let TenantScope {
        mut tx,
        tenant,
        user,
        ..
    } = scope(app, req.headers(), Some(tenant), "member.suspend").await?;
    let target = uuid_param("userId", target)?;
    let version = expected(req.headers())?;
    let obj = object(&req)?;
    let mut errors = vec![];
    let reason = text(obj.get("reason"), "reason", 1, 500, &mut errors);
    let confirm = obj.get("confirmRole").and_then(Value::as_str);
    match action {
        Transition::Suspend => check_keys(obj, &["reason"], &mut errors),
        Transition::Reinstate => {
            if obj.contains_key("confirmRole") && !matches!(confirm, Some("owner" | "admin")) {
                errors.push(issue(
                    "confirmRole",
                    r#"Invalid option: expected one of "owner"|"admin""#,
                ));
            }
            check_keys(obj, &["reason", "confirmRole"], &mut errors);
        }
    }
    if !errors.is_empty() {
        return Err(invalid(errors));
    }
    // The original functions take an int4. Membership versions are positive, so zero is
    // always stale and preserves the functions' authorization and identity checks.
    let expected_version = i32::try_from(version).unwrap_or(0);
    let mut metadata = json!({});
    let row=match action {
        Transition::Suspend => {
            let reviews=items(&mut tx,REVIEWS,&target).await?;
            let plans=items(&mut tx,PLANS,&target).await?;
            metadata=json!({"openNamedReviews":reviews.items.len(),"openNamedReviewsTruncated":reviews.truncated,"heldReadyPlans":plans.items.len(),"heldReadyPlansTruncated":plans.truncated});
            sqlx::query("SELECT outcome,version,suspension_id::text FROM auth.suspend_member($1::text::uuid,$2,$3)").bind(&target).bind(expected_version).bind(reason).fetch_one(&mut *tx).await?
        }
        Transition::Reinstate => sqlx::query("SELECT outcome,version,suspension_id::text,reinstatement_id::text FROM auth.reinstate_member($1::text::uuid,$2,$3,$4)").bind(&target).bind(expected_version).bind(reason).bind(confirm).fetch_one(&mut *tx).await?
    };
    let (audit, event) = match (action, row.try_get::<&str, _>("outcome")?) {
        (Transition::Suspend, "suspended") => ("member.suspended", "MemberSuspended"),
        (Transition::Reinstate, "reinstated") => ("member.reinstated", "MemberReinstated"),
        (Transition::Suspend, "forbidden") => {
            return Err(Problem::ForbiddenDetail(
                "Only an active owner can suspend a member.",
            ));
        }
        (Transition::Reinstate, "forbidden") => {
            return Err(Problem::ForbiddenDetail(
                "Only an active owner can reinstate a member.",
            ));
        }
        (Transition::Suspend, "service") => {
            return Err(Problem::ForbiddenDetail(
                "The organization’s service identity is not a person and cannot be suspended.",
            ));
        }
        (Transition::Reinstate, "service") => {
            return Err(Problem::ForbiddenDetail(
                "The organization’s service identity is not a person and cannot be reinstated.",
            ));
        }
        (_, "not_found") => return Err(Problem::MissingDetail(NO_PERSON)),
        (_, "stale") => return Err(Problem::PreconditionFailed(STALE, None)),
        (_, "self") => return Err(Problem::ResourceConflict(SELF)),
        (_, "not_active") => {
            return Err(Problem::ResourceConflict(
                "This membership is not active, so it cannot be suspended.",
            ));
        }
        (_, "not_suspended") => {
            return Err(Problem::ResourceConflict(
                "This membership is not suspended, so there is nothing to reinstate.",
            ));
        }
        (_, "no_record") => return Err(Problem::ResourceConflict(NO_RECORD)),
        (_, "confirm_role") => {
            return Err(Problem::InvalidInput(
                "Reinstating an owner or admin restores that access; confirm the role to restore it.",
                json!([issue(
                    "confirmRole",
                    "Confirm that their owner or admin access is restored."
                )]),
            ));
        }
        _ => return Err(Problem::Internal),
    };
    let version = row.try_get::<i32, _>("version")?;
    let suspension = row.try_get::<String, _>("suspension_id")?;
    let mut payload = json!({"id":target,"suspensionId":suspension});
    metadata["version"] = json!(version);
    metadata["suspensionId"] = json!(suspension);
    let member = person(&mut tx, &target).await?;
    if matches!(action, Transition::Reinstate) {
        let restored = row.try_get::<String, _>("reinstatement_id")?;
        let reviews = items(&mut tx, REVIEWS, &target).await?;
        metadata["role"] = member["role"].clone();
        metadata["designRoles"] = member["designRoles"].clone();
        metadata["openNamedReviews"] = json!(reviews.items.len());
        metadata["openNamedReviewsTruncated"] = json!(reviews.truncated);
        metadata["reinstatementId"] = json!(restored);
        payload["reinstatementId"] = json!(restored);
    }
    Change {
        tenant: &tenant,
        user: &user,
        id,
        key: &target,
        kind: "membership",
        version,
    }
    .record(&mut tx, audit, event, metadata, payload)
    .await?;
    tx.commit().await?;
    tagged(member, &json!(version))
}

fn design_roles(req: &Request) -> Result<Vec<String>, Problem> {
    let obj = object(req)?;
    let mut errors = vec![];
    let mut roles = vec![];
    if let Some(items) = obj.get("roles").and_then(Value::as_array) {
        let mut valid = true;
        for (i, v) in items.iter().enumerate() {
            if let Some(r @ ("creative_director" | "product_designer")) = v.as_str() {
                roles.push(r.to_string());
            } else {
                valid = false;
                errors.push(issue(
                    &format!("roles.{i}"),
                    r#"Invalid option: expected one of "creative_director"|"product_designer""#,
                ));
            }
        }
        if items.len() > 2 {
            errors.push(issue("roles", "Too big: expected array to have <=2 items"));
        }
        if valid && roles.iter().collect::<std::collections::HashSet<_>>().len() != roles.len() {
            errors.push(issue("roles", "roles must be unique"));
        }
    } else {
        errors.push(issue(
            "roles",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(obj.get("roles"))
            ),
        ));
    }
    check_keys(obj, &["roles"], &mut errors);
    if errors.is_empty() {
        Ok(roles)
    } else {
        Err(invalid(errors))
    }
}
async fn replace_roles(
    app: &App,
    req: Request,
    id: &RequestId,
    tenant: &str,
    target: &str,
) -> Result<Entity, Problem> {
    let TenantScope {
        mut tx,
        tenant,
        user,
        ..
    } = scope(app, req.headers(), Some(tenant), "member.roles").await?;
    let target = uuid_param("userId", target)?;
    let roles = design_roles(&req)?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("design-roles:{tenant}:{target}"))
        .execute(&mut *tx)
        .await?;
    person(&mut tx, &target).await?;
    let current: Vec<String> = sqlx::query_scalar(
        "SELECT role FROM member_roles WHERE user_id=$1::text::uuid ORDER BY role",
    )
    .bind(&target)
    .fetch_all(&mut *tx)
    .await?;
    let added: Vec<_> = roles
        .iter()
        .filter(|r| !current.contains(r))
        .cloned()
        .collect();
    let removed: Vec<_> = current
        .iter()
        .filter(|r| !roles.contains(r))
        .cloned()
        .collect();
    if !added.is_empty() || !removed.is_empty() {
        sqlx::query("DELETE FROM member_roles WHERE user_id=$1::text::uuid AND role=ANY($2)")
            .bind(&target)
            .bind(&removed)
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO member_roles (tenant_id,user_id,role,assigned_by) SELECT $1::text::uuid,$2::text::uuid,r,$3::text::uuid FROM unnest($4::text[]) r ON CONFLICT(tenant_id,user_id,role) DO NOTHING")
        .bind(&tenant).bind(&target).bind(&user).bind(&added).execute(&mut *tx).await?;
        Change {
            tenant: &tenant,
            user: &user,
            id,
            key: &target,
            kind: "membership",
            version: 1,
        }
        .record(
            &mut tx,
            "member.design_roles_changed",
            "MemberDesignRolesChanged",
            json!({"added":added,"removed":removed,"roles":roles}),
            json!({"id":target,"roles":roles}),
        )
        .await?;
    }
    let member = person(&mut tx, &target).await?;
    tx.commit().await?;
    Ok(Entity(member))
}

pub async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Extension(action): Extension<Transition>,
    Path((tenant, target)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    impact(&app, &headers, &tenant, &target, action)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
pub async fn change(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Extension(action): Extension<Transition>,
    Path((tenant, target)): Path<(String, String)>,
    req: Request,
) -> Response {
    apply(&app, req, &id, &tenant, &target, action)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
pub async fn roles(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((tenant, target)): Path<(String, String)>,
    req: Request,
) -> Response {
    replace_roles(&app, req, &id, &tenant, &target)
        .await
        .map(IntoResponse::into_response)
        .unwrap_or_else(|e| e.response(&id))
}
