//! Deprecation, retirement and consumer migration plans for published interface versions.
mod completion;
pub(super) mod proposals;
use super::*;
use crate::tenants::issue;
use axum::{
    Router,
    extract::Request,
    routing::{get, post},
};

const VERSION: &str = concat!(
    "WITH remaining AS (",
    include_str!("lifecycle/remaining.sql"),
    ") ",
    include_str!("lifecycle/version.sql")
);
const PLAN: &str = include_str!("lifecycle/plan.sql");
#[derive(Clone, Copy, PartialEq)]
enum Action {
    Deprecate,
    Retire,
    Status,
    Approve,
}
impl Action {
    fn key(self) -> &'static str {
        match self {
            Self::Deprecate | Self::Retire => "versionId",
            Self::Status => "migrationId",
            Self::Approve => "proposalId",
        }
    }
}
pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/interfaces/{interface_id}/change-proposals",
            get(proposals::list),
        )
        .route(
            "/v1/change-proposals/{proposal_id}",
            get(proposals::get_proposal),
        )
        .route(
            "/v1/change-proposals/{proposal_id}/decision",
            post(proposals::decide),
        )
        .route(
            "/v1/consumer-migrations/{migration_id}/complete",
            post(completion::handler),
        )
        .route(
            "/v1/interface-versions/{version_id}/migrations",
            get(read_version),
        )
        .route(
            "/v1/change-proposals/{proposal_id}/migration-plan",
            get(read_plan),
        )
        .route(
            "/v1/interface-versions/{version_id}/deprecate",
            post(write).layer(Extension(Action::Deprecate)),
        )
        .route(
            "/v1/interface-versions/{version_id}/retire",
            post(write).layer(Extension(Action::Retire)),
        )
        .route(
            "/v1/consumer-migrations/{migration_id}/status",
            post(write).layer(Extension(Action::Status)),
        )
        .route(
            "/v1/change-proposals/{proposal_id}/approve-plan",
            post(write).layer(Extension(Action::Approve)),
        )
}

async fn view(tx: &mut Tx, key: &str, query: &'static str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(query)
        .bind(key)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    serde_json::from_str(&raw).map_err(|_| Problem::Internal)
}
fn tag(v: Value, version: &Value) -> Response {
    ([(header::ETAG, format!("\"{version}\""))], Entity(v)).into_response()
}
fn tagged(v: Value, field: &str) -> Response {
    let version = v[field].clone();
    tag(v, &version)
}
async fn read_version(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key, false)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn read_plan(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key, true)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn read(app: &App, headers: &HeaderMap, key: &str, plan: bool) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "catalog.read").await?;
    let key = uuid_param(if plan { "proposalId" } else { "versionId" }, key)?;
    let v = view(&mut ctx.tx, &key, if plan { PLAN } else { VERSION }).await?;
    ctx.tx.commit().await?;
    Ok(tagged(v, if plan { "version" } else { "lifecycleVersion" }))
}
fn precondition(current: i32, expected: i64) -> Result<(), Problem> {
    if i64::from(current) != expected {
        return Err(Problem::PreconditionFailed(
            "The record changed since you loaded it.",
            Some(current),
        ));
    }
    Ok(())
}
fn parsed(req: &Request, action: Action) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let mut keys = vec![];
    let mut out = json!({});
    if action == Action::Deprecate {
        keys.extend(["sunsetDate", "replacementVersionId"]);
        let date = integration_input::string("sunsetDate", obj.get("sunsetDate"), &mut errors);
        if date.is_some_and(|s| !input::iso_date(s)) {
            errors.push(issue("sunsetDate", "Invalid ISO date"));
        }
        out["sunsetDate"] = json!(date);
        if let Some(v) = obj.get("replacementVersionId") {
            let id = integration_input::string("replacementVersionId", Some(v), &mut errors);
            if id.is_some_and(|s| !valid_dto_uuid(s)) {
                errors.push(issue("replacementVersionId", "Invalid UUID"));
            }
            out["replacementVersionId"] = json!(id);
        }
    }
    if action == Action::Status {
        keys.push("status");
        input::choice("status", obj.get("status"), &["in_progress"], &mut errors);
    }
    keys.push("reason");
    out["reason"] = json!(input::text(
        obj.get("reason"),
        "reason",
        1,
        2000,
        &mut errors
    ));
    input::check_keys(obj, &keys, &mut errors);
    if errors.is_empty() {
        Ok(out)
    } else {
        Err(input::invalid(errors))
    }
}
async fn write(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Extension(action): Extension<Action>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    apply(&app, &id, action, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn apply(
    app: &App,
    id: &RequestId,
    action: Action,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(
        app,
        req.headers(),
        None,
        if action == Action::Status {
            "catalog.write"
        } else {
            "reuse.decide"
        },
    )
    .await?;
    let key = uuid_param(action.key(), key)?;
    let expected = write::expected(req.headers())?;
    let data = parsed(&req, action)?;
    let reason = data["reason"].as_str().ok_or(Problem::Internal)?;
    let response = match action {
        Action::Status => status(&mut ctx, id, &key, expected, reason).await?,
        Action::Approve => approve(&mut ctx, id, &key, expected, reason).await?,
        Action::Retire | Action::Deprecate => {
            version_change(&mut ctx, id, &key, expected, action, &data).await?
        }
    };
    ctx.tx.commit().await?;
    Ok(response)
}
async fn audit(
    ctx: &mut TenantScope,
    id: &RequestId,
    kind: &'static str,
    key: &str,
    action: &str,
    event: &str,
    data: Value,
) -> Result<(), Problem> {
    let mut payload = json!({"id":key});
    for (k, v) in data.as_object().ok_or(Problem::Internal)? {
        payload[k] = v.clone();
    }
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key,
        kind,
        version: 1,
    }
    .record(&mut ctx.tx, action, event, data, payload)
    .await
}
fn guard(err: sqlx::Error) -> Problem {
    if err
        .as_database_error()
        .is_some_and(|e| e.is_check_violation())
    {
        Problem::ResourceConflict("The version’s lifecycle changed concurrently. Reload.")
    } else {
        err.into()
    }
}
async fn version_change(
    ctx: &mut TenantScope,
    id: &RequestId,
    key: &str,
    expected: i64,
    action: Action,
    data: &Value,
) -> Result<Response, Problem> {
    let v=sqlx::query("SELECT v.company_id::text,v.interface_id::text,v.lifecycle,v.lifecycle_version,v.semantic_version FROM interface_versions v JOIN interfaces i ON i.id=v.interface_id WHERE v.id=$1::text::uuid FOR UPDATE OF v")
        .bind(key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let life: &str = v.try_get("lifecycle")?;
    let dep = action == Action::Deprecate;
    if !matches!(ctx.role.as_str(), "owner" | "admin") {
        return Err(Problem::ForbiddenDetail(if dep {
            "Deprecation is decided by an owner or admin."
        } else {
            "Retirement is decided by an owner or admin."
        }));
    }
    precondition(v.try_get("lifecycle_version")?, expected)?;
    if dep {
        if life != "active" {
            return Err(Problem::LifecycleConflict(format!(
                "This version is already {life}."
            )));
        }
        let date = data["sunsetDate"].as_str().ok_or(Problem::Internal)?;
        if date <= chrono::Utc::now().date_naive().to_string().as_str() {
            return Err(Problem::InvalidInput(
                "The sunset date must be in the future.",
                json!([issue("sunsetDate", "must be after today")]),
            ));
        }
        let replacement = data["replacementVersionId"].as_str();
        if let Some(dest) = replacement {
            sqlx::query("SELECT 1 FROM interface_versions WHERE id=$1::text::uuid AND interface_id=$2::text::uuid AND id<>$3::text::uuid AND lifecycle='active'")
                .bind(dest).bind(v.try_get::<&str,_>("interface_id")?).bind(key).fetch_optional(&mut *ctx.tx).await?.ok_or_else(||Problem::InvalidInput("The replacement must be another active version of the same interface.",json!([issue("replacementVersionId","not an active sibling version")])))?;
        }
        sqlx::query("UPDATE interface_versions SET lifecycle='deprecated',deprecated_at=clock_timestamp(),sunset_date=$2::text::date,replacement_version_id=$3::text::uuid WHERE id=$1::text::uuid")
            .bind(key).bind(date).bind(replacement).execute(&mut *ctx.tx).await.map_err(guard)?;
        let edges:Vec<String>=sqlx::query_scalar("SELECT e.id::text FROM dependency_edges e JOIN applications a ON a.id=e.consumer_application_id
            WHERE interface_version_id=$1::text::uuid AND e.retired_at IS NULL AND e.provenance<>'inferred_candidate' ORDER BY a.name,e.id").bind(key).fetch_all(&mut *ctx.tx).await?;
        let reason = data["reason"].as_str().ok_or(Problem::Internal)?;
        for edge in &edges {
            catalog::dependencies::migrate_consumer(&mut ctx.tx, edge, &ctx.user, reason).await?;
        }
        audit(ctx,id,"interface_version",key,"interface_version.deprecated","InterfaceVersionDeprecated",json!({"sunsetDate":date,"replacementVersionId":replacement,"migrations":edges.len(),"reason":reason})).await?;
    } else {
        if life != "deprecated" {
            return Err(Problem::ResourceConflict(if life == "retired" {
                "This version is already retired."
            } else {
                "Deprecate the version (with a sunset date and consumer migrations) before retiring it."
            }));
        }
        let remaining: Vec<String> = sqlx::query_scalar(concat!(
            "SELECT consumer_application_id::text FROM (",
            include_str!("lifecycle/remaining.sql"),
            ") r ORDER BY consumer_application_id"
        ))
        .bind(key)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let mut exception = None;
        if !remaining.is_empty() {
            let target =
                json!({"interfaceVersionId":key,"unmigratedConsumerApplicationIds":remaining});
            let digest =
                aicos_workspace::revision(aicos_js_json::stringify::canonical(&target).as_bytes());
            exception=sqlx::query_scalar::<_,String>("SELECT id::text FROM approval_requests WHERE company_id=$1::text::uuid AND action='contract.retire_exception' AND status='executed' AND target_digest=$2 ORDER BY executed_at DESC,id DESC LIMIT 1")
                .bind(v.try_get::<&str,_>("company_id")?).bind(digest).fetch_optional(&mut *ctx.tx).await?;
            if exception.is_none() {
                return Err(Problem::LifecycleConflict(format!(
                    "{} consumer(s) have not migrated off {}. Retire after they migrate, or with an executed contract.retire_exception approval for exactly these consumers.",
                    remaining.len(),
                    v.try_get::<&str, _>("semantic_version")?
                )));
            }
        }
        sqlx::query("UPDATE interface_versions SET lifecycle='retired',retired_at=clock_timestamp() WHERE id=$1::text::uuid").bind(key).execute(&mut *ctx.tx).await.map_err(guard)?;
        audit(ctx,id,"interface_version",key,"interface_version.retired","InterfaceVersionRetired",json!({"reason":data["reason"],"exceptionApprovalId":exception,"unmigratedConsumerApplicationIds":remaining})).await?;
    }
    Ok(tagged(
        view(&mut ctx.tx, key, VERSION).await?,
        "lifecycleVersion",
    ))
}
async fn status(
    ctx: &mut TenantScope,
    id: &RequestId,
    key: &str,
    expected: i64,
    reason: &str,
) -> Result<Response, Problem> {
    let row=sqlx::query("SELECT m.version,m.status,m.interface_version_id::text,v.lifecycle FROM consumer_migrations m JOIN tasks t ON t.id=m.migration_task_id JOIN interface_versions v ON v.id=m.interface_version_id WHERE m.id=$1::text::uuid FOR UPDATE OF m")
        .bind(key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    precondition(row.try_get("version")?, expected)?;
    open_migration(row.try_get("lifecycle")?, row.try_get("status")?)?;
    if row.try_get::<&str, _>("status")? != "pending" {
        return Err(Problem::ResourceConflict(
            "This migration is already in progress.",
        ));
    }
    let version:i32=sqlx::query_scalar("UPDATE consumer_migrations SET status='in_progress',status_reason=$2 WHERE id=$1::text::uuid RETURNING version")
        .bind(key).bind(reason).fetch_one(&mut *ctx.tx).await?;
    let target: &str = row.try_get("interface_version_id")?;
    audit(
        ctx,
        id,
        "consumer_migration",
        key,
        "consumer_migration.in_progress",
        "ConsumerMigrationChanged",
        json!({"interfaceVersionId":target,"reason":reason}),
    )
    .await?;
    Ok(tag(
        view(&mut ctx.tx, target, VERSION).await?,
        &json!(version),
    ))
}
fn open_migration(lifecycle: &str, status: &str) -> Result<(), Problem> {
    if lifecycle == "retired" {
        return Err(Problem::ResourceConflict(
            "The version is retired; its migrations are closed.",
        ));
    }
    if !matches!(status, "pending" | "in_progress") {
        return Err(Problem::LifecycleConflict(format!(
            "This migration is already {status}."
        )));
    }
    Ok(())
}

async fn approve(
    ctx: &mut TenantScope,
    id: &RequestId,
    key: &str,
    expected: i64,
    reason: &str,
) -> Result<Response, Problem> {
    let row=sqlx::query("SELECT version,proposed_by::text,status,plan_approved_by IS NOT NULL AS approved, company_id::text,
        ARRAY(SELECT c->>'migrationTaskId' FROM jsonb_array_elements(known_consumers) c WHERE c->>'migrationTaskId' IS NOT NULL) AS tasks FROM change_proposals WHERE id=$1::text::uuid FOR UPDATE")
        .bind(key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    precondition(row.try_get("version")?, expected)?;
    if row.try_get::<&str, _>("proposed_by")? == ctx.user {
        return Err(Problem::ForbiddenDetail(
            "The person who proposed the change cannot approve its migration plan.",
        ));
    }
    if !matches!(ctx.role.as_str(), "owner" | "admin") {
        return Err(Problem::ForbiddenDetail(
            "A migration plan is approved by an owner or admin.",
        ));
    }
    if row.try_get("approved")? {
        return Err(Problem::ResourceConflict(
            "The migration plan is already approved.",
        ));
    }
    let state: &str = row.try_get("status")?;
    if matches!(state, "rejected" | "superseded") {
        return Err(Problem::LifecycleConflict(format!(
            "The change proposal is {state}."
        )));
    }
    sqlx::query("UPDATE change_proposals SET plan_approved_by=$2::text::uuid,plan_approved_at=clock_timestamp(),plan_approval_reason=$3 WHERE id=$1::text::uuid").bind(key).bind(&ctx.user).bind(reason).execute(&mut *ctx.tx).await?;
    let mut moved = vec![];
    let mut waiting = vec![];
    let why = String::from_utf16_lossy(
        &format!("migration plan approved: {reason}")
            .encode_utf16()
            .take(2000)
            .collect::<Vec<_>>(),
    );
    for task in row.try_get::<Vec<String>, _>("tasks")? {
        let blocked:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM task_dependencies d JOIN tasks t ON t.id=d.depends_on_task_id WHERE d.task_id=$1::text::uuid AND t.state NOT IN ('accepted','cancelled'))").bind(&task).fetch_one(&mut *ctx.tx).await?;
        if blocked {
            waiting.push(task);
            continue;
        }
        let changed = sqlx::query(
            "UPDATE tasks SET state='ready' WHERE id=$1::text::uuid AND state='proposed'",
        )
        .bind(&task)
        .execute(&mut *ctx.tx)
        .await?;
        if changed.rows_affected() == 0 {
            continue;
        }
        sqlx::query("INSERT INTO task_transitions(tenant_id,company_id,task_id,from_state,to_state,actor_type,actor_id,reason,correlation_id)
            VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,'proposed','ready','human',$4::text::uuid,$5,$6::text::uuid)")
            .bind(&ctx.tenant).bind(row.try_get::<&str,_>("company_id")?).bind(&task).bind(&ctx.user).bind(&why).bind(&id.0).execute(&mut *ctx.tx).await?;
        moved.push(task);
    }
    audit(
        ctx,
        id,
        "change_proposal",
        key,
        "change_proposal.plan_approved",
        "MigrationPlanApproved",
        json!({"reason":reason,"readyTasks":moved,"waitingTasks":waiting}),
    )
    .await?;
    Ok(tagged(view(&mut ctx.tx, key, PLAN).await?, "version"))
}
