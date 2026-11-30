use super::*;
use crate::{request::JsonBody, resources::write::expected};
use axum::extract::Request;

pub(in crate::resources::plans) async fn dismiss(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    remove(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn remove(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param("draftId", key)?;
    let expected = expected(req.headers())?;
    let seen = if req
        .extensions()
        .get::<JsonBody>()
        .is_some_and(|v| !v.0.is_null())
    {
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let revision = obj.get("assignmentRevision").and_then(|v| {
            input::integer_at_least(
                Some(v),
                "assignmentRevision",
                0,
                "Too small: expected number to be >=0",
                &mut errors,
            )
        });
        input::check_keys(obj, &["assignmentRevision"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        revision
    } else {
        None
    };
    let d = locked(&mut ctx.tx, &key).await?;
    let r = Route::load(&mut ctx.tx, &key).await?;
    let receives = match r.recipient.as_deref() {
        Some(who) => who == ctx.user,
        None => matches!(ctx.role.as_str(), "owner" | "admin"),
    };
    if !receives {
        return Err(Problem::ForbiddenDetail(
            "Only the person this plan waits for can dismiss it from their queue: its creator or the teammate it was handed to, or owners and admins when that person can no longer apply plans.",
        ));
    }
    if seen.is_some_and(|v| v != i64::from(r.revision)) {
        return Err(Problem::PreconditionFailed(
            "This plan was handed off since you saw it. Reload your queue; nothing was dismissed.",
            None,
        ));
    }
    let prior:Option<chrono::DateTime<chrono::Utc>>=sqlx::query_scalar("SELECT dismissed_at FROM plan_draft_queue_dismissals WHERE draft_id=$1::text::uuid AND draft_version=$2::bigint AND assignment_revision=$3 AND user_id=$4::text::uuid")
        .bind(&key).bind(expected).bind(r.revision).bind(&ctx.user).fetch_optional(&mut *ctx.tx).await?;
    let stamp = if let Some(t) = prior {
        t
    } else {
        check_version(&d, expected)?;
        let status: &str = d.try_get("status")?;
        if !matches!(status, "ready" | "failed") {
            return Err(Problem::LifecycleConflict(format!(
                "Only a ready or failed plan waits in the queue; this one is {status}."
            )));
        }
        let version: i32 = d.try_get("version")?;
        let stamp=sqlx::query_scalar("INSERT INTO plan_draft_queue_dismissals(tenant_id,company_id,draft_id,draft_version,assignment_revision,user_id)
            VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::uuid) RETURNING dismissed_at")
            .bind(&ctx.tenant).bind(d.try_get::<&str,_>("company_id")?).bind(&key).bind(version).bind(r.revision).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
        let objective: &str = d.try_get("objective_id")?;
        change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"plan_draft",version:1}.record(&mut ctx.tx,"plan_draft.queue_dismissed","PlanDraftQueueDismissed",
            json!({"draftVersion":version,"assignmentRevision":r.revision,"objectiveId":objective,"status":status}),json!({"draftId":key,"objectiveId":objective,"draftVersion":version})).await?;
        stamp
    };
    ctx.tx.commit().await?;
    Ok(Entity(json!({"draftId":key,"draftVersion":expected,"assignmentRevision":r.revision,"dismissedAt":stamp.to_rfc3339_opts(chrono::SecondsFormat::Millis,true)})).into_response())
}
