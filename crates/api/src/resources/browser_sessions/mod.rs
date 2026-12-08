//! ADR-0227 addendum (Cowork 13b): open one recorded search citation in a controlled, isolated
//! browser session.
//!
//! A session belongs to the person who opened it and to one citation (run, tool sequence,
//! citation number) that the run's `web_search` receipt recorded (resolved through slice 13's
//! read model, and checked again by the database). It is bound to the citation's origin as its
//! only approved destination, to an expiring worker lease and generation, and to a control holder
//! (the person, or the run's own employee for a bounded time). Stop and clear revoke agent
//! control first; clear advances the generation so no older command or worker report counts.
//!
//! No browser runtime is qualified (`aicos_render::browser::QUALIFIED_RUNTIMES` is empty). A
//! deployment refuses to open sessions unless `AICOS_BROWSER_SESSIONS=enabled` says it runs an
//! isolated worker; the citation then still opens as an ordinary external link. Live browsing
//! (the worker's process) is not part of this module.
mod read;
mod write;
use super::{TenantScope, Tx, input, scope, uuid_param};
use crate::{App, http::Problem};
use aicos_render::browser;
use axum::{
    Router,
    http::StatusCode,
    routing::{get, post},
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/agent-runs/{run_id}/browser-sessions",
            get(read::list).post(write::create),
        )
        .route("/v1/browser-sessions/{session_id}", get(read::one))
        .route(
            "/v1/browser-sessions/{session_id}/navigation",
            post(write::navigate),
        )
        .route(
            "/v1/browser-sessions/{session_id}/control",
            post(write::control),
        )
        .route("/v1/browser-sessions/{session_id}/stop", post(write::stop))
        .route("/v1/browser-sessions/{session_id}/clear", post(write::clear))
}

/// Most sessions one run lists for the caller.
const LIST_MAX: i64 = 50;
/// Most navigations one session accepts (the commands table bounds it as well).
const COMMANDS_MAX: i32 = 100;
/// Default and bounds of an agent control grant, in seconds.
const AGENT_DEFAULT: i32 = 600;

/// Whether this deployment says it runs an isolated browser worker.
fn enabled() -> bool {
    std::env::var("AICOS_BROWSER_SESSIONS").is_ok_and(|v| v == "enabled")
}

fn isolation() -> Value {
    let reason = if enabled() {
        "Isolated browsing is enabled on this deployment, but no browser runtime is qualified yet (ADR-0227): a session opens only when an isolated worker claims it."
    } else {
        "No isolated browser is enabled on this deployment, so citations open only as ordinary external links."
    };
    json!({"available": enabled(), "qualified": !browser::QUALIFIED_RUNTIMES.is_empty() && enabled(), "reason": reason})
}

fn unavailable() -> Problem {
    Problem::CodedConflict(
        "browser_isolation_unavailable",
        "No isolated browser is enabled on this deployment. Nothing was opened; use the external link."
            .into(),
        None,
    )
}

fn inactive(state: &str) -> Problem {
    Problem::CodedConflict(
        "browser_session_inactive",
        format!("This browser session is {state}; it does not accept that action. Nothing changed."),
        None,
    )
}

fn denied(code: &str) -> Problem {
    Problem::Refused(
        StatusCode::FORBIDDEN,
        "browser_destination_denied",
        format!("That address is outside this session's approved destinations ({code}). Nothing was sent."),
    )
}

/// ISO-8601 UTC text of a timestamp column, as a static SQL fragment.
macro_rules! iso {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}

/// The state a session is in now: a live state whose lease expired (or a request no worker
/// claimed in time) is a lost worker.
const SESSION: &str = concat!(
    r#"SELECT s.id::text, s.company_id::text, s.project_id::text, s.run_id::text,
       s.owner_user_id::text, s.tool_seq, s.event_seq, s.citation_ref, s.citation_rank,
       s.citation_title, s.source_origin, s.source_path, s.query, "#,
    iso!("s.retrieved_at"),
    r#" AS retrieved_at, s.response_sha256, s.broker_receipt_id::text, s.connector,
       s.approved_origins, s.state AS stored_state, s.generation, s.runtime_identity, "#,
    iso!("s.lease_expires_at"),
    r#" AS lease_expires_at, s.control_holder, s.control_revision, s.control_agent_id::text, "#,
    iso!("s.control_expires_at"),
    r#" AS control_expires_at, s.control_expires_at > now() AS control_unexpired,
       s.version, "#,
    iso!("s.created_at"),
    r#" AS created_at, "#,
    iso!("s.updated_at"),
    r#" AS updated_at,
       CASE WHEN s.state IN ('active','stopping') AND s.lease_expires_at <= now() THEN 'worker_lost'
            WHEN s.state = 'requested' AND s.created_at <= now() - browser_session_claim_window()
              THEN 'worker_lost'
            ELSE s.state END AS state,
       CASE WHEN s.state IN ('active','stopping') AND s.lease_expires_at <= now()
              THEN 'The isolated worker stopped renewing its lease.'
            WHEN s.state = 'requested' AND s.created_at <= now() - browser_session_claim_window()
              THEN 'No isolated worker claimed the session in time.'
            ELSE s.state_reason END AS state_reason
  FROM browser_sessions s
 WHERE ($1::text IS NULL OR s.id=$1::text::uuid) AND ($2::text IS NULL OR s.run_id=$2::text::uuid)
 ORDER BY s.created_at DESC, s.id DESC LIMIT $3"#
);

/// Sessions as DTOs (RLS: the caller's own sessions only).
async fn sessions(
    tx: &mut Tx,
    role: &str,
    id: Option<&str>,
    run: Option<&str>,
) -> Result<Vec<Value>, Problem> {
    let rows = sqlx::query(SESSION)
        .bind(id)
        .bind(run)
        .bind(LIST_MAX)
        .fetch_all(&mut **tx)
        .await?;
    let writer = aicos_authz::can(role, "run.start");
    let mut out = Vec::with_capacity(rows.len());
    for r in &rows {
        let id: String = r.try_get("id")?;
        let controls = sqlx::query(concat!(
            "SELECT revision, holder, agent_id::text, ",
            iso!("expires_at"),
            " AS expires_at, reason, changed_by::text, ",
            iso!("created_at"),
            " AS at FROM browser_session_controls WHERE session_id=$1::text::uuid ORDER BY revision DESC LIMIT 50"
        ))
        .bind(&id)
        .fetch_all(&mut **tx)
        .await?
        .iter()
        .map(|c| -> Result<Value, Problem> {
            Ok(json!({
                "revision": c.try_get::<i32,_>("revision")?, "holder": c.try_get::<&str,_>("holder")?,
                "agentId": c.try_get::<Option<&str>,_>("agent_id")?,
                "expiresAt": c.try_get::<Option<&str>,_>("expires_at")?,
                "reason": c.try_get::<&str,_>("reason")?, "changedBy": c.try_get::<&str,_>("changed_by")?,
                "at": c.try_get::<&str,_>("at")?,
            }))
        })
        .collect::<Result<Vec<_>, _>>()?;
        let commands = sqlx::query(concat!(
            "SELECT seq, generation, control_revision, actor, target_origin, target_path, state, ",
            iso!("created_at"),
            " AS at FROM browser_session_commands WHERE session_id=$1::text::uuid ORDER BY seq DESC LIMIT 100"
        ))
        .bind(&id)
        .fetch_all(&mut **tx)
        .await?
        .iter()
        .map(|c| -> Result<Value, Problem> {
            Ok(json!({
                "seq": c.try_get::<i32,_>("seq")?, "generation": c.try_get::<i32,_>("generation")?,
                "controlRevision": c.try_get::<i32,_>("control_revision")?,
                "actor": c.try_get::<&str,_>("actor")?, "origin": c.try_get::<&str,_>("target_origin")?,
                "path": c.try_get::<&str,_>("target_path")?, "state": c.try_get::<&str,_>("state")?,
                "at": c.try_get::<&str,_>("at")?,
            }))
        })
        .collect::<Result<Vec<_>, _>>()?;
        let navigation = sqlx::query(concat!(
            "SELECT seq, generation, actor, kind, origin, path, disposition, reason, ",
            iso!("created_at"),
            " AS at FROM browser_session_events WHERE session_id=$1::text::uuid ORDER BY seq LIMIT 200"
        ))
        .bind(&id)
        .fetch_all(&mut **tx)
        .await?
        .iter()
        .map(|e| -> Result<Value, Problem> {
            Ok(json!({
                "seq": e.try_get::<i32,_>("seq")?, "generation": e.try_get::<i32,_>("generation")?,
                "actor": e.try_get::<&str,_>("actor")?, "kind": e.try_get::<&str,_>("kind")?,
                "origin": e.try_get::<Option<&str>,_>("origin")?, "path": e.try_get::<Option<&str>,_>("path")?,
                "disposition": e.try_get::<&str,_>("disposition")?,
                "reason": e.try_get::<Option<&str>,_>("reason")?, "at": e.try_get::<&str,_>("at")?,
            }))
        })
        .collect::<Result<Vec<_>, _>>()?;
        let receipts = sqlx::query(concat!(
            "SELECT kind, generation, requested_by::text, ",
            iso!("requested_at"),
            " AS requested_at, disposition, profile_disposed, runtime_identity, reason, ",
            iso!("confirmed_at"),
            " AS confirmed_at FROM browser_session_receipts WHERE session_id=$1::text::uuid ORDER BY requested_at, kind LIMIT 100"
        ))
        .bind(&id)
        .fetch_all(&mut **tx)
        .await?
        .iter()
        .map(|x| -> Result<Value, Problem> {
            Ok(json!({
                "kind": x.try_get::<&str,_>("kind")?, "generation": x.try_get::<i32,_>("generation")?,
                "requestedBy": x.try_get::<&str,_>("requested_by")?,
                "requestedAt": x.try_get::<&str,_>("requested_at")?,
                "disposition": x.try_get::<&str,_>("disposition")?,
                "profileDisposed": x.try_get::<Option<bool>,_>("profile_disposed")?,
                "runtime": x.try_get::<Option<&str>,_>("runtime_identity")?,
                "reason": x.try_get::<Option<&str>,_>("reason")?,
                "confirmedAt": x.try_get::<Option<&str>,_>("confirmed_at")?,
            }))
        })
        .collect::<Result<Vec<_>, _>>()?;
        let state: String = r.try_get("state")?;
        let parsed = browser::State::parse(&state).ok_or(Problem::Internal)?;
        let holder: &str = r.try_get("control_holder")?;
        let unexpired = r.try_get::<Option<bool>, _>("control_unexpired")?.unwrap_or(false);
        let active = parsed == browser::State::Active;
        let identity: Option<&str> = r.try_get("runtime_identity")?;
        out.push(json!({
            "id": id,
            "companyId": r.try_get::<&str,_>("company_id")?,
            "projectId": r.try_get::<&str,_>("project_id")?,
            "runId": r.try_get::<&str,_>("run_id")?,
            "ownerId": r.try_get::<&str,_>("owner_user_id")?,
            "source": {
                "toolSeq": r.try_get::<i32,_>("tool_seq")?,
                "eventSeq": r.try_get::<i32,_>("event_seq")?,
                "citationRef": r.try_get::<i32,_>("citation_ref")?,
                "rank": r.try_get::<Option<i32>,_>("citation_rank")?,
                "title": r.try_get::<&str,_>("citation_title")?,
                "origin": r.try_get::<&str,_>("source_origin")?,
                "path": r.try_get::<&str,_>("source_path")?,
                "query": r.try_get::<Option<&str>,_>("query")?,
                "retrievedAt": r.try_get::<Option<&str>,_>("retrieved_at")?,
                "responseSha256": r.try_get::<Option<&str>,_>("response_sha256")?,
                "brokerReceiptId": r.try_get::<Option<&str>,_>("broker_receipt_id")?,
                "connector": r.try_get::<Option<&str>,_>("connector")?,
            },
            "approvedOrigins": r.try_get::<Vec<String>,_>("approved_origins")?,
            "state": state,
            "stateReason": r.try_get::<Option<&str>,_>("state_reason")?,
            "generation": r.try_get::<i32,_>("generation")?,
            "runtime": {
                "identity": identity,
                "qualified": identity.is_some_and(browser::qualified),
                "leaseExpiresAt": r.try_get::<Option<&str>,_>("lease_expires_at")?,
            },
            "control": {
                "holder": holder,
                "revision": r.try_get::<i32,_>("control_revision")?,
                "agentId": r.try_get::<Option<&str>,_>("control_agent_id")?,
                "expiresAt": r.try_get::<Option<&str>,_>("control_expires_at")?,
                "current": active && (holder == "person" || unexpired),
            },
            "controlHistory": controls,
            "commands": commands,
            "navigation": navigation,
            "receipts": receipts,
            "version": r.try_get::<i32,_>("version")?,
            "createdAt": r.try_get::<&str,_>("created_at")?,
            "updatedAt": r.try_get::<&str,_>("updated_at")?,
            "viewer": {
                "canNavigate": writer && active && holder == "person",
                "canControl": writer && active,
                "canStop": writer && parsed.stoppable(),
                "canClear": writer && parsed.clearable(),
            },
        }));
    }
    Ok(out)
}

/// One visible session, or a scoped miss.
async fn session(tx: &mut Tx, role: &str, id: &str) -> Result<Value, Problem> {
    sessions(tx, role, Some(id), None)
        .await?
        .pop()
        .ok_or(Problem::Missing)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isolation_is_never_reported_qualified() {
        assert_eq!(isolation()["qualified"], false);
    }

    #[test]
    fn refusals_carry_stable_codes() {
        assert_eq!(unavailable().description().1, "browser_isolation_unavailable");
        assert_eq!(inactive("stopped").description().1, "browser_session_inactive");
        assert_eq!(denied("origin_not_approved").description().0, StatusCode::FORBIDDEN);
        assert_eq!(denied("x").description().1, "browser_destination_denied");
    }
}
