//! Discarding, revoking and the 24-hour sweeper. Every disposal runs in the custody definer
//! (migration 0239), which removes the bytes, closes any transcript and writes a content-free
//! receipt verifying that no byte row is left.
use super::{media_json, not_staged, with_actions};
use crate::resources::sessions::records::session;
use crate::resources::{scope, uuid_param, write::expected};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::header,
    response::{IntoResponse, Response},
};
use serde_json::json;

/// `DELETE S/media/{id}` (If-Match: the media revision): discard the caller's staged media, or
/// revoke their sent attachment. Either way the bytes are removed now, with a receipt.
pub(super) async fn remove(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session_id, media_id)): Path<(String, String)>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let sid = uuid_param("sessionId", &session_id)?;
        let mid = uuid_param("mediaId", &media_id)?;
        let revision = expected(req.headers())?;
        session(&mut ctx.tx, &sid, false).await?;
        let current: (String, i32) = sqlx::query_as(
            "SELECT state,revision FROM cowork_session_media
              WHERE session_id=$1::text::uuid AND id=$2::text::uuid AND user_id=$3::text::uuid",
        )
        .bind(&sid)
        .bind(&mid)
        .bind(&ctx.user)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        let reason = match current.0.as_str() {
            "staged" => "discarded",
            "sent" => "revoked",
            other => return Err(not_staged(other)),
        };
        let (code,): (String,) =
            sqlx::query_as("SELECT code FROM public.cowork_session_media_discard($1::text::uuid,$2,$3)")
                .bind(&mid)
                .bind(revision as i32)
                .bind(reason)
                .fetch_one(&mut *ctx.tx)
                .await?;
        match code.as_str() {
            "ok" => {}
            "stale" => {
                return Err(Problem::PreconditionFailed(
                    "This media changed since you saw it (it was reviewed or sent in another tab). Nothing was removed.",
                    Some(current.1),
                ));
            }
            "state" => return Err(not_staged(&current.0)),
            _ => return Err(Problem::Missing),
        }
        let media = with_actions(media_json(&mut ctx.tx, &sid, &mid).await?, &ctx.user, true);
        let etag = media["revision"].as_i64().unwrap_or(0);
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            (
                [(header::ETAG, format!("\"{etag}\""))],
                Entity(json!({ "media": media })),
            )
                .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// One sweeper pass: dispose of staged media past its 24-hour deadline (any tenant), whatever
/// became of the request that staged it. Returns how many items were disposed of.
pub(crate) async fn pass(app: &App) -> Result<usize, Problem> {
    let n: i32 = sqlx::query_scalar("SELECT auth.cowork_session_media_expire(100)")
        .fetch_one(&app.db)
        .await?;
    Ok(n.max(0) as usize)
}
