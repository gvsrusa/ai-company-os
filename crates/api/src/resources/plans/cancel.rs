use super::*;
use crate::request::JsonBody;
use axum::extract::Request;

pub(super) async fn cancel(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    withdraw(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn withdraw(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param("draftId", key)?;
    let expected = write::expected(req.headers())?;
    if req
        .extensions()
        .get::<JsonBody>()
        .is_some_and(|body| !body.0.is_null())
    {
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        input::check_keys(obj, &[], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
    }
    // The worker takes this lock before authorizing another billable model call.
    sqlx::query("SELECT plan_generation_lock($1::text::uuid)")
        .bind(&key)
        .execute(&mut *ctx.tx)
        .await?;
    let dispatch: Option<String> = sqlx::query_scalar(
        "SELECT state FROM plan_dispatches WHERE draft_id=$1::text::uuid FOR UPDATE",
    )
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let row = locked(&mut ctx.tx, &key).await?;
    if row.try_get::<&str, _>("created_by")? != ctx.user
        && !matches!(ctx.role.as_str(), "owner" | "admin")
    {
        return Err(Problem::ForbiddenDetail(
            "Only the person who drafted this plan, or an owner or admin, can cancel its generation.",
        ));
    }
    let status: &str = row.try_get("status")?;
    if status != "cancelled" {
        let version: i32 = row.try_get("version")?;
        check_version(&row, expected)?;
        if !matches!(status, "draft" | "generating") {
            return Err(Problem::LifecycleConflict(format!(
                "Only a plan that is still being generated can be cancelled; this one is {status}."
            )));
        }
        let after_call:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM model_spend_reservations WHERE plan_draft_id=$1::text::uuid)")
            .bind(&key).fetch_one(&mut *ctx.tx).await?;
        sqlx::query("UPDATE plan_drafts SET status='cancelled',cancelled_at=clock_timestamp(),cancelled_by=$2::text::uuid,
            cancelled_after_call=$3,usage_measured=CASE WHEN $3 THEN usage_measured ELSE true END,updated_by=$2::text::uuid WHERE id=$1::text::uuid")
            .bind(&key).bind(&ctx.user).bind(after_call).execute(&mut *ctx.tx).await?;
        if dispatch.as_deref() == Some("pending") {
            sqlx::query("UPDATE plan_dispatches SET state='cancelled',settled_at=clock_timestamp(),last_error='The plan was cancelled before its hand-off was confirmed.' WHERE draft_id=$1::text::uuid")
                .bind(&key).execute(&mut *ctx.tx).await?;
        }
        change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"plan_draft",version:1}.record(&mut ctx.tx,"plan_draft.cancelled","PlanDraftCancelled",
            json!({"fromStatus":status,"fromVersion":version,"afterCall":after_call,"dispatch":dispatch,"planningRunId":row.try_get::<&str,_>("planning_run_id")?}),
            json!({"draftId":key,"objectiveId":row.try_get::<&str,_>("objective_id")?})).await?;
    }
    let dto = full(&mut ctx.tx, &key).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}
