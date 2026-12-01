mod create;
mod provider;
pub(crate) mod schedule;
mod sync;
use super::*;
use axum::{
    Router,
    extract::Request,
    routing::{get, patch},
};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/tasks/{task_id}/tracker-link",
            get(task_link).post(create::handler),
        )
        .route("/v1/tracker-links/{link_id}", patch(update))
        .route(
            "/v1/tracker-links/{link_id}/sync",
            axum::routing::post(sync::handler),
        )
        .route(
            "/v1/tracker-conflicts/{conflict_id}/resolve",
            axum::routing::post(sync::resolve),
        )
        .route("/v1/tracker-links/{link_id}/conflicts", get(conflicts))
}

async fn link(tx: &mut Tx, task: &str) -> Result<Value, Problem> {
    let row: String = sqlx::query_scalar(include_str!("trackers/link.sql"))
        .bind(task)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    serde_json::from_str(&row).map_err(|_| Problem::Internal)
}

async fn task_link(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("taskId", &key)?;
        let dto = link(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(write::versioned(dto))
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

async fn conflicts(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("linkId", &key)?;
        sqlx::query("SELECT 1 FROM tracker_links WHERE id=$1::text::uuid")
            .bind(&key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        let rows: Vec<String> = sqlx::query_scalar(concat!(
            include_str!("trackers/conflicts.sql"),
            " WHERE c.link_id=$1::text::uuid ORDER BY c.detected_at DESC LIMIT 100"
        ))
        .bind(&key)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let items: Vec<Value> = rows
            .iter()
            .map(|s| serde_json::from_str(s))
            .collect::<Result<_, _>>()
            .map_err(|_| Problem::Internal)?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    update_policy(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn update_policy(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param("linkId", key)?;
    let expected = write::expected(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    input::choice(
        "conflictPolicy",
        obj.get("conflictPolicy"),
        &["platform_wins", "tracker_wins", "manual"],
        &mut errors,
    );
    input::check_keys(obj, &["conflictPolicy"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let policy = obj
        .get("conflictPolicy")
        .and_then(Value::as_str)
        .ok_or(Problem::Internal)?;
    let (task,previous,version):(String,String,i32)=sqlx::query_as("SELECT task_id::text,conflict_policy,version FROM tracker_links WHERE id=$1::text::uuid FOR UPDATE")
        .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    if i64::from(version) != expected {
        return Err(Problem::PreconditionFailed(
            "If-Match does not match the current version.",
            None,
        ));
    }
    sqlx::query("UPDATE tracker_links SET conflict_policy=$2 WHERE id=$1::text::uuid")
        .bind(&key)
        .bind(policy)
        .execute(&mut *ctx.tx)
        .await?;
    let meta = json!({"linkId":key,"conflictPolicy":policy,"from":previous});
    let mut payload = meta.clone();
    payload["id"] = json!(task);
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &task,
        kind: "task",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "tracker_link.updated",
        "TrackerLinkUpdated",
        meta,
        payload,
    )
    .await?;
    let dto = link(&mut ctx.tx, &task).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}
async fn audit(
    tx: &mut Tx,
    change: &change::Change<'_>,
    action: &str,
    event: &str,
    metadata: Value,
) -> Result<(), Problem> {
    audit_as(tx, change, "human", action, event, metadata).await
}
async fn audit_as(
    tx: &mut Tx,
    change: &change::Change<'_>,
    actor: &str,
    action: &str,
    event: &str,
    metadata: Value,
) -> Result<(), Problem> {
    let mut payload = metadata.clone();
    payload["id"] = json!(change.key);
    change
        .record_as(tx, actor, action, event, metadata, payload)
        .await
}
