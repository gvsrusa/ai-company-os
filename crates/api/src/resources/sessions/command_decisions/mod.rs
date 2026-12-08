//! Cowork 14e (ADR-0243): command-bound authority for one session turn.
//!
//! - **The run** (its signed envelope in `Authorization: Bearer`, see [`backend`]) asks structured
//!   questions and invocation decisions, registers the named commands it runs with the stop
//!   capability it actually has, consumes an allow once at effect time, and reports command
//!   receipts. Nothing else can create these records.
//! - **People** with decision authority on the turn (who started it, or the session's owner or a
//!   manager, with `approval.decide`) answer or decline a question, allow or deny an invocation and
//!   request a stop where the backend advertised one ([`decide`]). Each resolves once; a stale
//!   digest, an expiry or an ended turn refuses with a stable code and changes nothing.
//! - `GET TURN/decisions` ([`read`]) restores everything pending after a reload. Every committed
//!   transition is also an `activity` event of the turn's existing stream (migration 0237).
mod backend;
mod decide;
mod read;
mod shape;

use crate::App;
use crate::http::Problem;
use crate::resources::Tx;
use axum::{
    Router,
    http::StatusCode,
    routing::{get, post},
};

pub fn router() -> Router<App> {
    let turn = "/v1/cowork-sessions/{session_id}/turns/{turn_id}";
    Router::new()
        .route(&format!("{turn}/decisions"), get(read::list))
        .route(
            &format!("{turn}/questions/{{request_id}}/answer"),
            post(decide::answer),
        )
        .route(
            &format!("{turn}/questions/{{request_id}}/decline"),
            post(decide::decline),
        )
        .route(
            &format!("{turn}/invocations/{{request_id}}/decision"),
            post(decide::invocation),
        )
        .route(
            &format!("{turn}/commands/{{command_id}}/stop"),
            post(decide::stop),
        )
        .route(
            "/v1/agent-runs/{run_id}/session-turn",
            get(backend::turn_identity),
        )
        .route(
            "/v1/agent-runs/{run_id}/session-decisions",
            post(backend::create_request),
        )
        .route(
            "/v1/agent-runs/{run_id}/session-decisions/{request_id}",
            get(backend::request_status),
        )
        .route(
            "/v1/agent-runs/{run_id}/session-decisions/{request_id}/use",
            post(backend::use_allow),
        )
        .route(
            "/v1/agent-runs/{run_id}/session-commands",
            post(backend::register_command),
        )
        .route(
            "/v1/agent-runs/{run_id}/session-command-stops",
            get(backend::pending_stops),
        )
        .route(
            "/v1/agent-runs/{run_id}/session-commands/{command_id}/receipts",
            post(backend::receipt),
        )
}

pub(super) fn refused(status: StatusCode, code: &'static str, detail: &str) -> Problem {
    Problem::Refused(status, code, detail.to_owned())
}
pub(super) fn conflict(code: &'static str, detail: &str) -> Problem {
    refused(StatusCode::CONFLICT, code, detail)
}

/// A database refusal from `run_effect_fence()` as a stable code (as the credential broker).
pub(super) fn fence_code(message: &str) -> &'static str {
    let reason = message
        .strip_prefix("run_effect_refused: ")
        .and_then(|m| m.split(':').next())
        .unwrap_or("");
    match reason {
        "company_paused" => "company_paused",
        "fleet_stopped" => "fleet_stopped",
        "mandate_inactive" => "mandate_inactive",
        "knowledge_quarantined" => "knowledge_quarantined",
        _ => "run_effect_refused",
    }
}

/// Passes the run's effect fence (paused company, fleet stop, mandate, cancellation, deadline,
/// ended run) or returns its refusal; the transaction stays usable either way.
pub(super) async fn fence(tx: &mut Tx, run: &str) -> Result<(), Problem> {
    sqlx::query("SAVEPOINT decision_fence")
        .execute(&mut **tx)
        .await?;
    let fenced = sqlx::query("SELECT run_effect_fence(auth.current_tenant_id(),$1::text::uuid)")
        .bind(run)
        .execute(&mut **tx)
        .await;
    if let Err(e) = fenced {
        let message = e
            .as_database_error()
            .map(|d| d.message().to_owned())
            .unwrap_or_else(|| "the run's effect fence refused".into());
        sqlx::query("ROLLBACK TO SAVEPOINT decision_fence")
            .execute(&mut **tx)
            .await?;
        let detail: String = message.chars().take(500).collect();
        return Err(conflict(fence_code(&message), &detail));
    }
    sqlx::query("RELEASE SAVEPOINT decision_fence")
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Whether the statement failed on a row-security check (an INSERT policy refused it).
pub(super) fn policy_violation(e: &sqlx::Error) -> bool {
    e.as_database_error()
        .and_then(|d| d.code())
        .is_some_and(|c| c == "42501")
}

#[cfg(test)]
mod tests {
    use super::fence_code;

    #[test]
    fn fence_refusals_keep_their_codes() {
        assert_eq!(
            fence_code("run_effect_refused: company_paused: x"),
            "company_paused"
        );
        assert_eq!(
            fence_code("run_effect_refused: fleet_stopped: x"),
            "fleet_stopped"
        );
        assert_eq!(fence_code("run_cancel_requested: x"), "run_effect_refused");
        assert_eq!(
            fence_code("run_effect_refused: the run already ended"),
            "run_effect_refused"
        );
    }
}
