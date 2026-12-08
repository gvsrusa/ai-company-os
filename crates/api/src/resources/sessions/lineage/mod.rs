//! ADR-0244 (Cowork 14f): fork at a message, reviewed cross-conversation `@@` disclosure and
//! sponsored agent-created conversations — lineage and disclosure.
//!
//! - **Fork** (`fork`): a person with a role on a session reviews a fork through one message and
//!   confirms exactly that review. The child is theirs alone and holds the parent's messages
//!   through that one (copied by a definer), the references they can still read and, as lineage,
//!   the file pins still qualified for them. Nothing else carries: no draft, participant,
//!   approval, turn or other execution authority, and no later message.
//! - **Disclosure** (`disclose`): an exact sanitized excerpt of one message is delivered once, as
//!   the person's own message, to one conversation of the same project they can write in, after
//!   they reviewed the text, the destination and who is in it. Both ends are checked again in the
//!   delivery transaction; a delivered excerpt is never disclosed again (one explicit hop).
//! - **Agent creation** (`agent`): the person who authorized a turn grants its run a bounded,
//!   expiring allowance; the run, authenticated by its signed envelope, creates empty
//!   conversations owned by that sponsor. Each consumes one slot under a row lock and starts no
//!   run.
//! - **Lineage** (`read`): where a session came from and which excerpts it sent and received; the
//!   other end of each is named only while the reader can still read it.
mod agent;
pub(in crate::resources) mod disclose;
mod fork;

use super::records::{self, iso, parse};
use crate::resources::{Tx, input, scope, sha256, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Map, Value, json};
use std::sync::LazyLock;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/cowork-sessions/{session_id}/forks/preview",
            post(fork::preview),
        )
        .route("/v1/cowork-sessions/{session_id}/forks", post(fork::create))
        .route("/v1/cowork-sessions/{session_id}/lineage", get(read))
        .route(
            "/v1/cowork-sessions/{session_id}/disclosures/preview",
            post(disclose::preview),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/disclosures",
            post(disclose::create),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/disclosures/{disclosure_id}",
            get(disclose::detail),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/turns/{turn_id}/session-allowance",
            get(agent::allowance)
                .post(agent::grant)
                .delete(agent::revoke),
        )
        .route(
            "/v1/agent-runs/{run_id}/cowork-sessions",
            post(agent::create),
        )
}

/// A visible session, the caller's role on it and what a review shows of it.
pub(in crate::resources) struct Visible {
    pub company: String,
    pub project: String,
    pub project_name: String,
    pub title: String,
    pub revision: i32,
    pub metadata_revision: i32,
    pub role: String,
}

/// The session `sid` as the caller sees it (RLS: owner or participant, never deleted) with their
/// role; anything else is not found. `lock` takes the row for an append.
pub(in crate::resources) async fn visible(
    tx: &mut Tx,
    tenant: &str,
    sid: &str,
    lock: bool,
) -> Result<Option<Visible>, Problem> {
    let sql = if lock {
        "SELECT s.company_id::text,s.project_id::text,p.name,s.title,s.revision,s.metadata_revision,
                auth.cowork_session_role($1::text::uuid,s.id)
           FROM cowork_sessions s JOIN projects p ON p.tenant_id=s.tenant_id AND p.id=s.project_id
          WHERE s.id=$2::text::uuid FOR UPDATE OF s"
    } else {
        "SELECT s.company_id::text,s.project_id::text,p.name,s.title,s.revision,s.metadata_revision,
                auth.cowork_session_role($1::text::uuid,s.id)
           FROM cowork_sessions s JOIN projects p ON p.tenant_id=s.tenant_id AND p.id=s.project_id
          WHERE s.id=$2::text::uuid"
    };
    let row: Option<(String, String, String, String, i32, i32, Option<String>)> =
        sqlx::query_as(sql)
            .bind(tenant)
            .bind(sid)
            .fetch_optional(&mut **tx)
            .await?;
    Ok(row.and_then(
        |(company, project, project_name, title, revision, metadata_revision, role)| {
            role.map(|role| Visible {
                company,
                project,
                project_name,
                title,
                revision,
                metadata_revision,
                role,
            })
        },
    ))
}

pub(super) async fn must_see(tx: &mut Tx, tenant: &str, sid: &str) -> Result<Visible, Problem> {
    visible(tx, tenant, sid, false)
        .await?
        .ok_or(Problem::Missing)
}

/// `sha256:` of a canonical JSON value under a domain label.
pub(in crate::resources) fn digest_of(label: &str, v: &Value) -> String {
    sha256(&format!("aicos {label}\n{v}"))
}

/// A `sha256:` digest field.
pub(in crate::resources) fn digest_field(
    obj: &Map<String, Value>,
    key: &str,
    errors: &mut Vec<Value>,
) -> Option<String> {
    match obj.get(key) {
        Some(Value::String(d)) if input::content_digest(d) => Some(d.clone()),
        other => {
            errors.push(issue(
                key,
                &format!(
                    "Invalid input: expected a sha256: digest, received {}",
                    type_name(other)
                ),
            ));
            None
        }
    }
}

/// A title for a new conversation: 1–200 characters once surrounding whitespace is removed.
pub(super) fn title_field<'a>(
    obj: &'a Map<String, Value>,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    input::text(obj.get("title"), "title", 1, records::TITLE_MAX, errors)
}

/// Removes what must never travel inside a delivered excerpt: control characters other than
/// newline and tab, and bidirectional embedding/override/isolate controls (which can make the
/// displayed text differ from the delivered one). Line breaks are normalized to `\n`.
pub(in crate::resources) fn sanitize(s: &str) -> String {
    s.replace("\r\n", "\n")
        .chars()
        .filter(|&c| {
            c == '\n'
                || c == '\t'
                || !(c.is_control()
                    || matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
                        | '\u{200E}' | '\u{200F}' | '\u{061C}'))
        })
        .collect()
}

/// ISO-8601 (milliseconds, UTC) of a timestamp.
pub(in crate::resources) fn iso_ms(t: chrono::DateTime<chrono::Utc>) -> String {
    t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub(super) fn refused(status: StatusCode, code: &'static str, detail: &str) -> Problem {
    Problem::Refused(status, code, detail.to_owned())
}

pub(in crate::resources) fn key_reuse(what: &str) -> Problem {
    refused(
        StatusCode::UNPROCESSABLE_ENTITY,
        "idempotency_key_reuse",
        &format!(
            "This request ID was already used for a different {what}. Nothing changed; the original stands."
        ),
    )
}

/// Advisory lock for one person's client request, so two confirmations of one review serialize
/// (the second returns the first's result).
pub(in crate::resources) async fn lock_request(
    tx: &mut Tx,
    kind: &str,
    actor: &str,
    client: &str,
) -> Result<(), Problem> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("cowork-lineage:{kind}:{actor}:{client}"))
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// The other end of a disclosure as JSON (`{sessionId,title,readable,messageId}`), the title only
/// while the reader can see that session. `{s}` and `{m}` are SQL expressions.
fn other_end(s: &str, m: &str) -> String {
    format!(
        "json_build_object('sessionId',{s},'messageId',{m},
            'title',(SELECT x.title FROM cowork_sessions x WHERE x.tenant_id=d.tenant_id AND x.id={s}),
            'readable',EXISTS(SELECT 1 FROM cowork_sessions x WHERE x.tenant_id=d.tenant_id AND x.id={s}))"
    )
}

/// `GET /v1/cowork-sessions/{session_id}/lineage` (project.read): where the session came from
/// and the excerpts it received and sent. A parent, origin session or other end the reader cannot
/// read now is named by ID only (`readable: false`, no title).
pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let sid = uuid_param("sessionId", &session)?;
        must_see(&mut ctx.tx, &ctx.tenant, &sid).await?;
        let body = lineage_json(&mut ctx.tx, &sid).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// The cap on listed excerpts in each direction (newest first).
const MARKS_MAX: i64 = 200;

static ORIGIN: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT CASE l.origin
           WHEN 'fork' THEN json_build_object('kind','fork',
             'parent',json_build_object('sessionId',l.parent_session_id,
                'title',(SELECT x.title FROM cowork_sessions x
                          WHERE x.tenant_id=l.tenant_id AND x.id=l.parent_session_id),
                'readable',EXISTS(SELECT 1 FROM cowork_sessions x
                          WHERE x.tenant_id=l.tenant_id AND x.id=l.parent_session_id),
                'messageId',l.parent_message_id,'sequence',l.parent_sequence),
             'prefixDigest',l.prefix_digest,'pins',l.pins,'referencesDropped',l.references_dropped,
             'createdBy',l.created_by,'createdAt',{created})
           ELSE json_build_object('kind','agent','agentId',l.agent_id,
             'agentName',(SELECT a.name FROM agents a WHERE a.tenant_id=l.tenant_id AND a.id=l.agent_id),
             'sponsorId',l.sponsor_id,'runId',l.run_id,'mandateId',l.mandate_id,
             'allowanceId',l.allowance_id,
             'originSession',json_build_object('sessionId',l.origin_session_id,
                'title',(SELECT x.title FROM cowork_sessions x
                          WHERE x.tenant_id=l.tenant_id AND x.id=l.origin_session_id),
                'readable',EXISTS(SELECT 1 FROM cowork_sessions x
                          WHERE x.tenant_id=l.tenant_id AND x.id=l.origin_session_id)),
             'createdAt',{created}) END::text
           FROM cowork_session_lineage l WHERE l.session_id=$1::text::uuid",
        created = iso!("l.created_at"),
    )
});

fn marks(mine: &str, msg: &str, os: &str, om: &str) -> String {
    format!(
        "SELECT json_build_object('disclosureId',d.id,'messageId',{msg},'actorId',d.actor_id,
            'other',CASE WHEN EXISTS(SELECT 1 FROM cowork_sessions x
                                      WHERE x.tenant_id=d.tenant_id AND x.id={os})
                         THEN {} ELSE NULL END,
            'deliveredAt',{})::text
           FROM cowork_session_disclosures d WHERE d.{mine}=$1::text::uuid
          ORDER BY d.delivered_at DESC, d.id DESC LIMIT $2",
        other_end(os, om),
        iso!("d.delivered_at"),
    )
}

static RECEIVED: LazyLock<String> = LazyLock::new(|| {
    marks(
        "destination_session_id",
        "d.destination_message_id",
        "d.source_session_id",
        "d.source_message_id",
    )
});
static SENT: LazyLock<String> = LazyLock::new(|| {
    marks(
        "source_session_id",
        "d.source_message_id",
        "d.destination_session_id",
        "d.destination_message_id",
    )
});

pub(super) async fn lineage_json(tx: &mut Tx, sid: &str) -> Result<Value, Problem> {
    let origin: Option<String> = sqlx::query_scalar(ORIGIN.as_str())
        .bind(sid)
        .fetch_optional(&mut **tx)
        .await?;
    let received: Vec<String> = sqlx::query_scalar(RECEIVED.as_str())
        .bind(sid)
        .bind(MARKS_MAX)
        .fetch_all(&mut **tx)
        .await?;
    let sent: Vec<String> = sqlx::query_scalar(SENT.as_str())
        .bind(sid)
        .bind(MARKS_MAX)
        .fetch_all(&mut **tx)
        .await?;
    let all = |rows: &[String]| rows.iter().map(|r| parse(r)).collect::<Result<Vec<_>, _>>();
    Ok(json!({
        "sessionId": sid,
        "origin": origin.as_deref().map(parse).transpose()?,
        "received": all(&received)?,
        "sent": all(&sent)?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizing_keeps_text_and_drops_controls_and_overrides() {
        assert_eq!(sanitize("plain text"), "plain text");
        assert_eq!(sanitize("a\r\nb\tc"), "a\nb\tc");
        assert_eq!(sanitize("x\u{0007}y\u{001b}[31mz"), "xy[31mz");
        assert_eq!(sanitize("pay \u{202E}1234\u{202C} now"), "pay 1234 now");
        assert_eq!(sanitize("\u{2066}iso\u{2069}"), "iso");
        assert_eq!(sanitize("émoji 👍 ok"), "émoji 👍 ok");
    }

    #[test]
    fn digests_are_labelled_and_stable() {
        let a = digest_of("x v1", &json!({"a":1}));
        assert_eq!(a, digest_of("x v1", &json!({"a":1})));
        assert_ne!(a, digest_of("y v1", &json!({"a":1})));
        assert_ne!(a, digest_of("x v1", &json!({"a":2})));
        assert!(a.starts_with("sha256:") && a.len() == 71);
    }

    #[test]
    fn titles_are_trimmed_and_bounded() {
        let obj = |v: Value| v.as_object().unwrap().clone();
        let mut errors = vec![];
        let o = obj(json!({"title":"  Fork of A "}));
        assert_eq!(title_field(&o, &mut errors), Some("Fork of A"));
        assert!(errors.is_empty());
        for bad in [json!({"title":"   "}), json!({"title":1}), json!({})] {
            let mut errors = vec![];
            let o = obj(bad.clone());
            title_field(&o, &mut errors);
            assert!(!errors.is_empty(), "{bad}");
        }
    }
}
