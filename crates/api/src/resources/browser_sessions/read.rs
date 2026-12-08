//! `GET /v1/agent-runs/{run_id}/browser-sessions` (`run.read`): whether this deployment opens
//! citations in an isolated browser, and the caller's own sessions for the run.
//! `GET /v1/browser-sessions/{session_id}` (`run.read`): one of the caller's sessions.
//! Reading changes nothing; another person's session (even for an admin) is not found.
use super::{isolation, scope, session, sessions, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
};
use axum::{
    extract::{Extension, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::json;

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let run = uuid_param("runId", &run)?;
        sqlx::query("SELECT 1 FROM agent_runs WHERE id=$1::text::uuid")
            .bind(&run)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        let items = sessions(&mut ctx.tx, &ctx.role, None, Some(&run)).await?;
        ctx.tx.commit().await?;
        Ok(Entity(json!({"runId":run,"isolation":isolation(),"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

pub(super) async fn one(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let key = uuid_param("sessionId", &key)?;
        let dto = session(&mut ctx.tx, &ctx.role, &key).await?;
        ctx.tx.commit().await?;
        Ok(Entity(dto).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
