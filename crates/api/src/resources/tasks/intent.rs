use super::*;
mod authorize;
pub(in crate::resources) use authorize::{Mode, record};
mod fields;
pub(super) use fields::run_start;

pub(super) async fn put(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    req: Request,
) -> Response {
    authorize::save(&app, &id, &task, req, false)
        .await
        .map(|v| Entity(v).into_response())
        .unwrap_or_else(|e| e.response(&id))
}
pub(super) async fn renew(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    req: Request,
) -> Response {
    authorize::save(&app, &id, &task, req, true)
        .await
        .map(|v| Entity(v).into_response())
        .unwrap_or_else(|e| e.response(&id))
}
pub(super) async fn cancel(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    cancel_active(&app, &id, &key, &headers)
        .await
        .map(|dto| Entity(dto).into_response())
        .unwrap_or_else(|p| p.response(&id))
}

async fn cancel_active(
    app: &App,
    id: &RequestId,
    key: &str,
    headers: &HeaderMap,
) -> Result<Value, Problem> {
    let mut ctx = scope(app, headers, None, "run.start").await?;
    let task = uuid_param("taskId", key)?;
    sqlx::query("SELECT 1 FROM tasks WHERE id=$1::text::uuid")
        .bind(&task)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let intent:String=sqlx::query_scalar("UPDATE task_run_intents SET state='cancelled',cancelled_at=clock_timestamp(),cancelled_by=$2::text::uuid
        WHERE task_id=$1::text::uuid AND state='active' AND run_id IS NULL RETURNING id::text")
        .bind(&task).bind(&ctx.user).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::MissingDetail("This task has no active run intent to cancel."))?;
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
        "task.run_intent.cancelled",
        "TaskRunIntentCancelled",
        json!({"intentId":intent}),
        json!({"taskId":task,"intentId":intent}),
    )
    .await?;
    let dto = detail::rows(
        &mut ctx.tx,
        &intent,
        concat!(include_str!("intent.sql"), " WHERE i.id=$1::text::uuid"),
    )
    .await?
    .pop()
    .ok_or(Problem::Internal)?;
    ctx.tx.commit().await?;
    Ok(dto)
}
