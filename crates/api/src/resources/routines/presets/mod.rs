//! ADR-0231 addendum 2 (Cowork 19c): create routines from presets or conversation history and
//! run one on demand.
//!
//! - `GET /v1/companies/{company_id}/routine-presets`: the schedule presets (revision 1).
//! - `POST /v1/cowork-sessions/{session_id}/routine-drafts/preview`: the terms a preset and,
//!   optionally, selected and redacted messages of the conversation would approve (06c's
//!   selection contract, resolved under the caller's own access), as 19b previews them, plus the
//!   conversation, preset and history references. Nothing is written.
//! - `POST /v1/cowork-sessions/{session_id}/routine-drafts` (Idempotency-Key): approve exactly the
//!   previewed terms (same basis, else 412) as a recurring routine of the conversation; revision,
//!   pause, resume and cancel stay 19b's routes.
//! - `GET /v1/cowork-sessions/{session_id}/routines`: every routine of the conversation, each with
//!   its own terms, next trigger, provenance and remaining bound.
//! - `GET /v1/recurring-routines/{routine_id}/occurrences`: the routine's ledger, newest first,
//!   with each occurrence's origin (`scheduled`, `catch_up` or `manual`).
//! - `POST /v1/recurring-routines/{routine_id}/run-now` (Idempotency-Key): one manual occurrence
//!   of the revision the person saw, decided under the routine lock the scheduler takes with the
//!   same sponsor, context and cap checks; the schedule cursor and next trigger do not move.
mod catalog;
mod drafts;
mod ledger;
mod run_now;

use super::super::{Tx, scope, uuid_param};
use crate::{
    App,
    http::{Problem, RequestId},
};
use axum::{
    Router,
    http::HeaderMap,
    routing::{get, post},
};
use serde_json::{Value, json};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/routine-presets",
            get(catalog::list),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/routine-drafts/preview",
            post(drafts::preview),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/routine-drafts",
            post(drafts::create),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/routines",
            get(ledger::conversation),
        )
        .route(
            "/v1/recurring-routines/{routine_id}/occurrences",
            get(ledger::occurrences),
        )
        .route(
            "/v1/recurring-routines/{routine_id}/run-now",
            post(run_now::run_now),
        )
}

/// ISO-8601 UTC text of a timestamp column, as a static SQL fragment.
macro_rules! iso_sql {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}
pub(super) use iso_sql;

/// A conversation the caller can read (owner or participant, not deleted), else 404.
struct Session {
    id: String,
    company: String,
    project: String,
    title: String,
}

async fn session(tx: &mut Tx, raw: &str) -> Result<Session, Problem> {
    let id = uuid_param("sessionId", raw)?;
    let (company, project, title): (String, String, String) = sqlx::query_as(
        "SELECT s.company_id::text, s.project_id::text, s.title FROM cowork_sessions s
          WHERE s.id=$1::text::uuid
            AND auth.routine_session_revision(s.id, s.project_id, auth.current_user_id()) IS NOT NULL",
    )
    .bind(&id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    Ok(Session {
        id,
        company,
        project,
        title,
    })
}

const KEY_PATTERN: &str = "Idempotency-Key must be 8-128 characters of [A-Za-z0-9._:-].";

/// The required Idempotency-Key of a create.
fn request_key(headers: &HeaderMap) -> Result<String, Problem> {
    let key = headers
        .get("idempotency-key")
        .map(|v| v.to_str().unwrap_or(""))
        .ok_or_else(|| {
            Problem::InvalidInput(
                "Idempotency-Key is required.",
                json!([{"path":"Idempotency-Key","message":"required"}]),
            )
        })?;
    if !valid_key(key) {
        return Err(Problem::InvalidInput(
            KEY_PATTERN,
            json!([{"path":"Idempotency-Key","message":"invalid format"}]),
        ));
    }
    Ok(key.to_owned())
}

fn valid_key(key: &str) -> bool {
    (8..=128).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

/// `sha256:` of the canonical JSON of `[label, value]`.
fn digest(label: &str, value: &Value) -> String {
    let canonical = aicos_js_json::stringify::canonical(&json!([label, value]));
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(
            &ring::digest::SHA256,
            canonical.as_bytes()
        ))
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_keys_are_bounded() {
        assert!(valid_key("abcdefgh"));
        assert!(valid_key("run-now:2026-12-08.1"));
        assert!(!valid_key("short"));
        assert!(!valid_key("has space in it"));
        assert!(!valid_key(&"x".repeat(129)));
        let mut h = HeaderMap::new();
        assert!(request_key(&h).is_err());
        h.insert("idempotency-key", "abcdefgh12".parse().unwrap());
        assert_eq!(request_key(&h).ok().as_deref(), Some("abcdefgh12"));
    }

    #[test]
    fn digests_are_labelled_and_stable() {
        let a = digest("x v1", &json!({"b":1,"a":2}));
        assert_eq!(a, digest("x v1", &json!({"a":2,"b":1})));
        assert_ne!(a, digest("y v1", &json!({"a":2,"b":1})));
        assert!(a.starts_with("sha256:") && a.len() == 71);
    }
}
