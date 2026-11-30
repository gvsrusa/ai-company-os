mod candidates;
mod carry;
pub(super) mod links;
mod supersession;
mod trace;
use super::{TenantScope, change::Change, input, scope, uuid_param, write};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    idempotency::PostKey,
    tenants::issue,
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, patch},
};
use serde_json::{Map, Value, json};
use sqlx::Row;

const STALE: Problem = Problem::PreconditionFailed(
    "The requirement changed since you loaded it. Reload and retry.",
    None,
);

pub fn router() -> Router<App> {
    Router::new()
        .merge(links::router())
        .route(
            "/v1/requirements/{requirement_id}/carry-forward",
            get(carry::read).post(carry::forward),
        )
        .route(
            "/v1/requirements/{requirement_id}/follow-ups",
            axum::routing::post(carry::follow_up),
        )
        .route("/v1/requirements/{requirement_id}/trace", get(trace::read))
        .route(
            "/v1/requirements/{requirement_id}/link-candidates",
            get(candidates::list),
        )
        .route(
            "/v1/requirements/{requirement_id}/supersede",
            axum::routing::post(supersession::replace_or_drop),
        )
        .route(
            "/v1/projects/{project_id}/requirements",
            get(list).post(create),
        )
        .route("/v1/requirements/{requirement_id}", patch(update))
}

fn fields(req: &Request, creating: bool) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut out = Map::new();
    let mut errors = Vec::new();
    if creating || obj.contains_key("statement") {
        out.insert(
            "statement".into(),
            json!(input::text(
                obj.get("statement"),
                "statement",
                1,
                2000,
                &mut errors
            )),
        );
    }
    if let Some(v) = obj.get("rationale") {
        out.insert(
            "rationale".into(),
            json!(input::text(Some(v), "rationale", 0, 5000, &mut errors)),
        );
    } else if creating {
        out.insert("rationale".into(), json!(""));
    }
    if creating {
        input::check_keys(obj, &["statement", "rationale"], &mut errors);
    } else {
        if let Some(v) = obj.get("status") {
            if matches!(v.as_str(), Some("draft" | "agreed" | "superseded")) {
                out.insert("status".into(), v.clone());
            } else {
                errors.push(issue(
                    "status",
                    r#"Invalid option: expected one of "draft"|"agreed"|"superseded""#,
                ));
            }
        }
        input::check_keys(obj, &["statement", "rationale", "status"], &mut errors);
        if !["statement", "rationale", "status"]
            .iter()
            .any(|field| obj.contains_key(*field))
        {
            errors.push(issue("(body)", "at least one field is required"));
        }
    }
    if errors.is_empty() {
        Ok(Value::Object(out))
    } else {
        Err(input::invalid(errors))
    }
}

fn entity(text: &str) -> Result<Value, Problem> {
    serde_json::from_str(text).map_err(|_| Problem::Internal)
}

async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read_list(&app, &headers, &key)
        .await
        .map(IntoResponse::into_response)
        .unwrap_or_else(|e| e.response(&id))
}

async fn read_list(app: &App, headers: &HeaderMap, key: &str) -> Result<Entity, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let project = uuid_param("projectId", key)?;
    sqlx::query("SELECT 1 FROM projects WHERE id=$1::text::uuid")
        .bind(&project)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let rows = sqlx::query(concat!(
        "SELECT ",
        include_str!("requirements/entity.sql"),
        include_str!("requirements/list.sql")
    ))
    .bind(project)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        let mut item = entity(row.try_get("entity")?)?;
        let extra: Map<String, Value> =
            serde_json::from_str(row.try_get("extra")?).map_err(|_| Problem::Internal)?;
        item.as_object_mut().ok_or(Problem::Internal)?.extend(extra);
        items.push(item);
    }
    ctx.tx.commit().await?;
    Ok(Entity(json!({"items":items})))
}

async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    insert(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn insert(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "requirement.write").await?;
    let project = uuid_param("projectId", key)?;
    let data = fields(&req, true)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return write::response(status, body);
    }
    let body = insert_draft(&mut ctx, id, &project, &data, None).await?;
    idem.store(&mut ctx.tx, &body).await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::CREATED, body)
}

fn rule_error(error: sqlx::Error, predecessor_key: Option<&str>) -> Problem {
    match (error.as_database_error(), predecessor_key) {
        (Some(e), Some(key)) if e.is_unique_violation() => {
            Problem::LifecycleConflict(format!("{key} already has a successor."))
        }
        (Some(e), _) if e.is_check_violation() => {
            Problem::ResourceConflict("This change breaks the requirement status rules.")
        }
        _ => error.into(),
    }
}

async fn insert_draft(
    ctx: &mut TenantScope,
    id: &RequestId,
    project: &str,
    data: &Value,
    predecessor: Option<(&str, &str)>,
) -> Result<Value, Problem> {
    let result: String=sqlx::query_scalar(concat!(
        "WITH r AS (INSERT INTO requirements(tenant_id,company_id,project_id,statement,rationale,created_by,replaces_id)
         SELECT tenant_id,company_id,id,$2,$3,$4::text::uuid,$5::text::uuid FROM projects WHERE id=$1::text::uuid RETURNING *) SELECT ",
        include_str!("requirements/entity.sql")," FROM r"))
        .bind(project).bind(data["statement"].as_str()).bind(data["rationale"].as_str()).bind(&ctx.user).bind(predecessor.map(|(id,_)|id))
        .fetch_optional(&mut *ctx.tx).await.map_err(|e| rule_error(e,predecessor.map(|(_,key)|key)))?.ok_or(Problem::Missing)?;
    let body = entity(&result)?;
    let key = body["id"].as_str().ok_or(Problem::Internal)?;
    let mut metadata = json!({"projectId":project,"key":body["key"],"statement":body["statement"]});
    if let Some((id, key)) = predecessor {
        metadata["replacesId"] = json!(id);
        metadata["replacesKey"] = json!(key);
    }
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key,
        kind: "requirement",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "requirement.created",
        "RequirementCreated",
        metadata,
        json!({"requirementId":key,"projectId":project,"key":body["key"]}),
    )
    .await?;
    Ok(body)
}

async fn decide(
    ctx: &mut TenantScope,
    key: &str,
    kind: &str,
    version: i32,
    successor: Option<&str>,
) -> Result<(), Problem> {
    sqlx::query("INSERT INTO requirement_decisions(tenant_id,company_id,project_id,requirement_id,kind,from_version,to_version,actor_id,successor_id,reason)
        SELECT tenant_id,company_id,project_id,id,$2,$3,version,$4::text::uuid,$5::text::uuid,
        CASE WHEN $2='agreed' THEN NULL ELSE supersession_reason END FROM requirements WHERE id=$1::text::uuid")
        .bind(key).bind(kind).bind(version).bind(&ctx.user).bind(successor).execute(&mut *ctx.tx).await?;
    Ok(())
}

async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    apply_update(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

fn editable(status: &str, key: &str, statement: &str, input: &Value) -> Result<(), Problem> {
    if status == "superseded" {
        return Err(Problem::LifecycleConflict(format!(
            "{key} is superseded and can no longer change."
        )));
    }
    match input["status"].as_str() {
        Some("superseded") => {
            return Err(Problem::LifecycleConflict(format!(
                "Replace or drop {key} with a reason to supersede it; its status alone cannot change to superseded."
            )));
        }
        Some(next) if next != status && (status, next) != ("draft", "agreed") => {
            return Err(Problem::LifecycleConflict(format!(
                "A requirement cannot move from {status} to {next}."
            )));
        }
        _ => {}
    }
    if status == "agreed" && input["statement"].as_str().is_some_and(|s| s != statement) {
        return Err(Problem::LifecycleConflict(format!(
            "{key} is agreed; replace it with a new requirement to change the statement."
        )));
    }
    Ok(())
}

async fn apply_update(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "requirement.write").await?;
    let key = uuid_param("requirementId", key)?;
    let expected = write::expected(req.headers())?;
    let mut data = fields(&req, false)?;
    let row = sqlx::query(
        "SELECT version,status,key,statement FROM requirements WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let version: i32 = row.try_get("version")?;
    if i64::from(version) != expected {
        return Err(STALE);
    }
    let status = row.try_get("status")?;
    editable(
        status,
        row.try_get("key")?,
        row.try_get("statement")?,
        &data,
    )?;
    let result:String=sqlx::query_scalar(concat!("WITH r AS (
        UPDATE requirements SET statement=coalesce($2,statement),rationale=coalesce($3,rationale),status=coalesce($4,status)
        WHERE id=$1::text::uuid AND version=$5 RETURNING *) SELECT ",include_str!("requirements/entity.sql")," FROM r"))
        .bind(&key).bind(data["statement"].as_str()).bind(data["rationale"].as_str()).bind(data["status"].as_str()).bind(version)
        .fetch_optional(&mut *ctx.tx).await.map_err(|e| if e.as_database_error().is_some_and(|d|d.is_check_violation()) {
            Problem::LifecycleConflict("This change breaks the requirement status rules.".into())
        } else { e.into() })?.ok_or(STALE)?;
    let body = entity(&result)?;
    if status == "draft" && body["status"] == "agreed" {
        decide(&mut ctx, &key, "agreed", version, None).await?;
    }
    let changed: Vec<_> = data
        .as_object()
        .ok_or(Problem::Internal)?
        .keys()
        .cloned()
        .collect();
    data["changed"] = json!(changed);
    data["fromVersion"] = json!(expected);
    data["toVersion"] = body["version"].clone();
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "requirement",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "requirement.updated",
        "RequirementUpdated",
        data,
        json!({"requirementId":key,"status":body["status"],"version":body["version"]}),
    )
    .await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::OK, body)
}
