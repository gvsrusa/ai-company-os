//! Cowork 06c (ADR-0223, reused): draft or revise a skill from selected conversation history.
//!
//! The author selects messages of a session they can read (`POST S/skill-drafts/preview`) and
//! marks passages to redact. The selection is resolved here from message IDs under the author's
//! own row security; a message of another session, tenant or a session they can no longer read is
//! refused. Only the selected, redacted text seeds the draft (a deterministic template: no model
//! or registry is called, and no history leaves the API). `POST S/skill-drafts` stores the
//! author-private draft against the reviewed selection digest; `GET/PATCH CO/skill-drafts/{id}`
//! read and edit its files (each edit is a numbered revision); `POST …/{id}/submit` freezes the
//! exact digest-pinned package as an unapproved 0204 skill version with content-free provenance.
//! Approval (`agent.manage`), activation and assignment stay the existing, separate actions;
//! a submission never approves, even for an owner/admin (migration 0234).
mod draft;
mod package;
mod select;
mod submit;

use super::super::{Tx, ensure_company, input, scope, uuid_param, valid_dto_uuid};
use super::versions::{self, manifest};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::issue,
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use package::Range;
use serde_json::{Map, Value, json};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/cowork-sessions/{session_id}/skill-drafts/preview",
            post(select::preview),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/skill-drafts",
            post(select::create),
        )
        .route("/v1/companies/{company_id}/skill-drafts", get(draft::list))
        .route(
            "/v1/companies/{company_id}/skill-drafts/{draft_id}",
            get(draft::read).patch(draft::edit),
        )
        .route(
            "/v1/companies/{company_id}/skill-drafts/{draft_id}/submit",
            post(submit::submit),
        )
}

/// ISO-8601 UTC (milliseconds) of a timestamp column, as a static SQL fragment.
macro_rules! iso {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}
pub(super) use iso;

/// One selected message as the reader can currently see it.
struct Message {
    pub id: String,
    pub sequence: i32,
    pub body: String,
    pub digest: String,
    pub author: String,
    pub you: bool,
}

/// The visible messages `ids` of `session`, in the order given. A missing one is an issue at its
/// index: another session's, another tenant's and an unreadable message look the same.
async fn messages(tx: &mut Tx, session: &str, ids: &[String]) -> Result<Vec<Message>, Problem> {
    let rows: Vec<(String, i32, String, String, String, bool)> = sqlx::query_as(
        "SELECT m.id::text,m.sequence,m.body,m.content_digest,
                m.author_id::text,m.author_id=auth.current_user_id()
           FROM cowork_session_messages m
          WHERE m.session_id=$1::text::uuid AND m.id=ANY($2::text[]::uuid[])",
    )
    .bind(session)
    .bind(ids)
    .fetch_all(&mut **tx)
    .await?;
    let mut errors = vec![];
    let mut out = vec![];
    for (i, id) in ids.iter().enumerate() {
        match rows.iter().find(|r| r.0 == *id) {
            Some(r) => out.push(Message {
                id: r.0.clone(),
                sequence: r.1,
                body: r.2.clone(),
                digest: r.3.clone(),
                author: r.4.clone(),
                you: r.5,
            }),
            None => errors.push(issue(
                &format!("messages.{i}.messageId"),
                "is not a message of this conversation that you can read",
            )),
        }
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(out)
}

/// The base a revision is drafted against: the company's installed, active version of `key`.
struct Base {
    pub version_id: String,
    pub version: String,
    pub digest: String,
    pub revision: i32,
    pub name: String,
    pub description: String,
    pub publisher: String,
    pub source: String,
    pub tools: Vec<String>,
    pub inputs: Value,
    pub outputs: Value,
    pub files: Vec<(String, String, String)>,
}

/// The installed active version of `key` in `company`, with its package, or none.
async fn installed_base(tx: &mut Tx, company: &str, key: &str) -> Result<Option<Base>, Problem> {
    let Some((vid, state, revision)) = versions::installed(tx, company, key).await? else {
        return Ok(None);
    };
    if state != "active" {
        return Ok(None);
    }
    let v = versions::version(tx, &vid, true).await?;
    let m = &v["manifest"];
    let s = |x: &Value| x.as_str().unwrap_or("").to_owned();
    Ok(Some(Base {
        version_id: vid,
        version: s(&v["version"]),
        digest: s(&v["packageDigest"]),
        revision,
        name: s(&m["name"]),
        description: s(&m["description"]),
        publisher: s(&m["publisher"]["name"]),
        source: s(&v["source"]),
        tools: manifest::strings(&m["requiredTools"]),
        inputs: m["inputs"].clone(),
        outputs: m["outputs"].clone(),
        files: package::files_from(&v["files"]),
    }))
}

/// The company's name, the publisher of a newly drafted company skill.
async fn company_name(tx: &mut Tx, company: &str) -> Result<String, Problem> {
    sqlx::query_scalar("SELECT name FROM companies WHERE id=$1::text::uuid")
        .bind(company)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)
}

/// The visible session's (company, project).
async fn session_scope(tx: &mut Tx, session: &str) -> Result<(String, String), Problem> {
    sqlx::query_as(
        "SELECT s.company_id::text,s.project_id::text FROM cowork_sessions s
           JOIN projects p ON p.tenant_id=s.tenant_id AND p.id=s.project_id
          WHERE s.id=$1::text::uuid",
    )
    .bind(session)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)
}

/// Strict `messages: [{messageId, redactions}]` (1..=20 distinct messages).
fn selection(obj: &Map<String, Value>, errors: &mut Vec<Value>) -> Vec<(String, Vec<Range>)> {
    let Some(items) = obj.get("messages").and_then(Value::as_array) else {
        errors.push(issue("messages", "Invalid input: expected array"));
        return vec![];
    };
    if items.is_empty() || items.len() > package::MESSAGES_MAX {
        errors.push(issue(
            "messages",
            &format!("select 1 to {} messages", package::MESSAGES_MAX),
        ));
        return vec![];
    }
    let mut out: Vec<(String, Vec<Range>)> = vec![];
    for (i, item) in items.iter().enumerate() {
        let at = format!("messages.{i}");
        let Some(o) = item.as_object() else {
            errors.push(issue(&at, "Invalid input: expected object"));
            continue;
        };
        input::check_keys(o, &["messageId", "redactions"], errors);
        let id = match o.get("messageId").and_then(Value::as_str) {
            Some(s) if valid_dto_uuid(s) => s.to_ascii_lowercase(),
            _ => {
                errors.push(issue(&format!("{at}.messageId"), "Invalid UUID"));
                continue;
            }
        };
        if out.iter().any(|(m, _)| *m == id) {
            errors.push(issue(&format!("{at}.messageId"), "listed twice"));
        }
        let r = package::ranges(o.get("redactions"), &format!("{at}.redactions"), errors);
        out.push((id, r));
    }
    out
}

/// One selected message after its redactions (Cowork 19c reuses this selection contract).
pub(crate) struct Selected {
    pub id: String,
    pub sequence: i32,
    pub digest: String,
    pub redactions: Value,
    pub excerpt: String,
}

/// Cowork 19c: resolve `{messages: [{messageId, redactions}]}` of `session` under the caller's
/// own access (06c's selection/redaction contract), in conversation order.
pub(crate) async fn select_history(
    tx: &mut Tx,
    session: &str,
    obj: &Map<String, Value>,
) -> Result<Vec<Selected>, Problem> {
    let mut errors = vec![];
    input::check_keys(obj, &["messages"], &mut errors);
    let selected = selection(obj, &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let ids: Vec<String> = selected.iter().map(|(id, _)| id.clone()).collect();
    let found = messages(tx, session, &ids).await?;
    let mut out = vec![];
    for (i, (m, (_, ranges))) in found.into_iter().zip(selected).enumerate() {
        match package::redact(&m.body, &ranges) {
            Ok(excerpt) => out.push(Selected {
                id: m.id,
                sequence: m.sequence,
                digest: m.digest,
                redactions: package::ranges_json(&ranges),
                excerpt,
            }),
            Err(why) => errors.push(issue(&format!("messages.{i}.redactions"), why)),
        }
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    out.sort_by_key(|s| s.sequence);
    Ok(out)
}

fn parse(raw: &str) -> Result<Value, Problem> {
    serde_json::from_str(raw).map_err(|_| Problem::Internal)
}

/// `{name}` must be a draft revision (>= 1).
fn draft_revision(obj: &Map<String, Value>, errors: &mut Vec<Value>) -> i64 {
    input::integer_at_least(
        obj.get("revision"),
        "revision",
        1,
        "Too small: expected number to be >=1",
        errors,
    )
    .unwrap_or(0)
}

fn stale_draft(current: i32) -> Problem {
    Problem::PreconditionFailed(
        "This draft changed since you opened it. Nothing was saved: reload it, then apply your edit again.",
        Some(current),
    )
}

fn respond(status: StatusCode, body: Value) -> Response {
    (status, Entity(body)).into_response()
}
