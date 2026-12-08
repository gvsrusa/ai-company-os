//! ADR-0228 (Cowork 14): resume two independent, project-scoped Cowork sessions.
//!
//! A session is personal to its creator inside one project of the caller's tenant. Every read
//! needs `project.read` and the session's owner (RLS hides everyone else's, and every deleted
//! one); creating, appending and drafting need `task.write`. A message carries text and immutable
//! references to an objective of the same company, or a task, run or plan draft of the same
//! project; each reference is resolved again on every read under the reader's own access, and is
//! never authority to start or resume anything. Folder attachments are not offered: no private
//! folder path is qualified on any deployment (BATCH3 "09").
mod drafts;
mod list;
mod messages;

use crate::resources::{Tx, input, query, scope, uuid_param, valid_dto_uuid};
use crate::{
    App,
    http::{Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::{Extension, Path, RawQuery, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::sync::LazyLock;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/projects/{project_id}/cowork-sessions",
            get(list::project).post(list::create),
        )
        .route(
            "/v1/companies/{company_id}/cowork-sessions",
            get(list::recents),
        )
        .route(
            "/v1/cowork-sessions/{session_id}",
            get(list::detail).delete(drafts::remove_session),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/messages",
            get(messages::page).post(messages::append),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/draft",
            axum::routing::put(drafts::save).delete(drafts::discard),
        )
}

pub(super) const TITLE_MAX: usize = 200;
pub(super) const BODY_MAX: usize = 20_000;
pub(super) const REFERENCES_MAX: usize = 10;
pub(super) const KINDS: [&str; 4] = ["objective", "task", "run", "planDraft"];

/// ISO-8601 UTC (milliseconds) of a timestamp expression.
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

/// The visible title and state of one reference `(kind, id)` inside session scope
/// `(company, project)`, or no row when the reader cannot see it there. `{k}`, `{i}`, `{c}` and
/// `{p}` are replaced by SQL expressions.
const RESOLVE: &str = "SELECT o.title, o.status AS state FROM objectives o
      WHERE {k}='objective' AND o.id={i} AND o.company_id={c}
    UNION ALL SELECT t.title, t.state FROM tasks t
      WHERE {k}='task' AND t.id={i} AND t.project_id={p}
    UNION ALL SELECT t.title, ar.state FROM agent_runs ar
      JOIN tasks t ON t.tenant_id=ar.tenant_id AND t.id=ar.task_id
      WHERE {k}='run' AND ar.id={i} AND ar.project_id={p}
    UNION ALL SELECT d.objective_title, d.status FROM plan_drafts d
      WHERE {k}='planDraft' AND d.id={i} AND d.project_id={p}
    LIMIT 1";

fn resolve_sql(k: &str, i: &str, c: &str, p: &str) -> String {
    RESOLVE
        .replace("{k}", k)
        .replace("{i}", i)
        .replace("{c}", c)
        .replace("{p}", p)
}

/// A reference as a reader sees it: retained (with its title and state) or inaccessible (no
/// title: the reader cannot see it in this session's scope, or it no longer exists).
fn reference_json(k: &str, i: &str, c: &str, p: &str) -> String {
    format!(
        "(SELECT json_build_object('kind',{k},'id',{i},
            'status',CASE WHEN x.title IS NULL THEN 'inaccessible' ELSE 'retained' END,
            'title',x.title,'state',x.state)
          FROM (SELECT 1) one LEFT JOIN LATERAL ({}) x ON true)",
        resolve_sql(k, i, c, p)
    )
}

/// One session (`s`, joined to its project `p`) as JSON text, with its latest message.
pub(super) static SESSION_JSON: LazyLock<String> = LazyLock::new(|| {
    concat!(
        "json_build_object('id',s.id,'companyId',s.company_id,
          'project',json_build_object('id',p.id,'name',p.name),
          'title',s.title,'revision',s.revision,
          'createdAt',",
        iso!("s.created_at"),
        ",'lastUsedAt',",
        iso!("s.last_used_at"),
        ",'purgeEligibleAt',",
        iso!("(s.last_used_at + interval '30 days')"),
        ",'lastMessage',(SELECT json_build_object('sequence',m.sequence,
              'snippet',left(m.body,140),'createdAt',",
        iso!("m.created_at"),
        ")
            FROM cowork_session_messages m
           WHERE m.tenant_id=s.tenant_id AND m.session_id=s.id
           ORDER BY m.sequence DESC LIMIT 1))::text"
    )
    .to_string()
});

/// One message (`m`, its session `s`) as JSON text, references in order.
pub(super) static MESSAGE_JSON: LazyLock<String> = LazyLock::new(|| {
    format!(
        "json_build_object('id',m.id,'sessionId',m.session_id,'sequence',m.sequence,
          'authorId',m.author_id,'clientMessageId',m.client_message_id,'body',m.body,
          'contentDigest',m.content_digest,'createdAt',{},
          'references',coalesce((SELECT json_agg({} ORDER BY r.position)
              FROM cowork_session_references r
             WHERE r.tenant_id=m.tenant_id AND r.message_id=m.id),'[]'::json))::text",
        iso!("m.created_at"),
        reference_json("r.kind", "r.ref_id", "s.company_id", "s.project_id"),
    )
});

/// The caller's session `id` (visible only to its owner while it is not deleted) and its scope.
pub(super) struct Session {
    pub company: String,
    pub project: String,
    pub revision: i32,
}

const SESSION_SCOPE: &str = "SELECT s.company_id::text,s.project_id::text,s.revision
      FROM cowork_sessions s JOIN projects p ON p.tenant_id=s.tenant_id AND p.id=s.project_id
     WHERE s.id=$1::text::uuid";
const SESSION_SCOPE_LOCKED: &str = "SELECT s.company_id::text,s.project_id::text,s.revision
      FROM cowork_sessions s JOIN projects p ON p.tenant_id=s.tenant_id AND p.id=s.project_id
     WHERE s.id=$1::text::uuid FOR UPDATE OF s";

pub(super) async fn session(tx: &mut Tx, id: &str, lock: bool) -> Result<Session, Problem> {
    let sql = if lock {
        SESSION_SCOPE_LOCKED
    } else {
        SESSION_SCOPE
    };
    let (company, project, revision): (String, String, i32) = sqlx::query_as(sql)
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    Ok(Session {
        company,
        project,
        revision,
    })
}

static SESSION_ONE: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT {} FROM cowork_sessions s JOIN projects p ON p.tenant_id=s.tenant_id AND p.id=s.project_id
          WHERE s.id=$1::text::uuid",
        *SESSION_JSON
    )
});
static MESSAGE_ONE: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT {} FROM cowork_session_messages m
          JOIN cowork_sessions s ON s.tenant_id=m.tenant_id AND s.id=m.session_id
          WHERE m.id=$1::text::uuid",
        *MESSAGE_JSON
    )
});
static REFERENCE_EXISTS: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT EXISTS({})",
        resolve_sql(
            "$1::text",
            "$2::text::uuid",
            "$3::text::uuid",
            "$4::text::uuid"
        )
    )
});

pub(in crate::resources) async fn session_json(tx: &mut Tx, id: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(SESSION_ONE.as_str())
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    parse(&raw)
}

pub(in crate::resources) async fn message_json(
    tx: &mut Tx,
    message: &str,
) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(MESSAGE_ONE.as_str())
        .bind(message)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    parse(&raw)
}

pub(in crate::resources) fn parse(raw: &str) -> Result<Value, Problem> {
    serde_json::from_str(raw).map_err(|_| Problem::Internal)
}

/// `[{kind,id}]`, at most ten, no duplicate. Ids are lowercased.
pub(super) fn references(v: Option<&Value>, errors: &mut Vec<Value>) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let items = match v {
        None => return out,
        Some(Value::Array(items)) => items,
        other => {
            errors.push(issue(
                "references",
                &format!(
                    "Invalid input: expected array, received {}",
                    type_name(other)
                ),
            ));
            return out;
        }
    };
    if items.len() > REFERENCES_MAX {
        errors.push(issue(
            "references",
            &format!("Too big: expected array to have <={REFERENCES_MAX} items"),
        ));
    }
    for (n, item) in items.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            errors.push(issue(
                &format!("references.{n}"),
                &format!(
                    "Invalid input: expected object, received {}",
                    type_name(Some(item))
                ),
            ));
            continue;
        };
        let before = errors.len();
        input::choice("kind", obj.get("kind"), &KINDS, errors);
        for e in errors.iter_mut().skip(before) {
            e["path"] = json!(format!("references.{n}.kind"));
        }
        let id = match obj.get("id") {
            Some(Value::String(s)) if valid_dto_uuid(s) => Some(s.to_ascii_lowercase()),
            Some(Value::String(_)) => {
                errors.push(issue(&format!("references.{n}.id"), "Invalid UUID"));
                None
            }
            other => {
                errors.push(issue(
                    &format!("references.{n}.id"),
                    &format!(
                        "Invalid input: expected string, received {}",
                        type_name(other)
                    ),
                ));
                None
            }
        };
        let mut extra = Vec::new();
        input::check_keys(obj, &["kind", "id"], &mut extra);
        for mut e in extra {
            e["path"] = json!(format!("references.{n}"));
            errors.push(e);
        }
        if let (Some(kind), Some(id)) = (obj.get("kind").and_then(Value::as_str), id)
            && KINDS.contains(&kind)
        {
            let pair = (kind.to_string(), id);
            if out.contains(&pair) {
                errors.push(issue(
                    &format!("references.{n}"),
                    "The same record is referenced twice",
                ));
            } else {
                out.push(pair);
            }
        }
    }
    out
}

/// Every reference must name a record the caller can see in the session's own scope. A record
/// of another project, company or tenant is refused exactly like one that does not exist.
pub(super) async fn check_references(
    tx: &mut Tx,
    s: &Session,
    refs: &[(String, String)],
) -> Result<(), Problem> {
    let mut errors = Vec::new();
    for (n, (kind, id)) in refs.iter().enumerate() {
        let found: bool = sqlx::query_scalar(REFERENCE_EXISTS.as_str())
            .bind(kind)
            .bind(id)
            .bind(&s.company)
            .bind(&s.project)
            .fetch_one(&mut **tx)
            .await?;
        if !found {
            errors.push(issue(
                &format!("references.{n}.id"),
                "No such record in this session's project",
            ));
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(Problem::ValidationDetail(
            "A referenced record is not in this session's project. Nothing was sent.".into(),
            Value::Array(errors),
        ))
    }
}

pub(super) fn refs_json(refs: &[(String, String)]) -> Value {
    Value::Array(refs.iter().map(|(k, i)| json!({"kind":k,"id":i})).collect())
}

/// The canonical content an exact replay must match: the body and the ordered references.
pub(in crate::resources) fn canonical(body: &str, refs: &[(String, String)]) -> String {
    json!({"body":body,"references":refs_json(refs)}).to_string()
}

/// `body`: 1–20 000 characters with something other than whitespace; kept exactly as sent.
pub(super) fn body_text<'a>(
    obj: &'a Map<String, Value>,
    min: usize,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    let v = obj.get("body");
    let Some(s) = v.and_then(Value::as_str) else {
        errors.push(issue(
            "body",
            &format!("Invalid input: expected string, received {}", type_name(v)),
        ));
        return None;
    };
    let len = s.encode_utf16().count();
    if len > BODY_MAX {
        errors.push(issue(
            "body",
            &format!("Too big: expected string to have <={BODY_MAX} characters"),
        ));
    } else if min > 0 && s.trim_matches(input::js_whitespace).is_empty() {
        errors.push(issue("body", "Write a message before sending it"));
    }
    Some(s)
}

pub(in crate::resources) fn uuid_field(
    obj: &Map<String, Value>,
    key: &str,
    errors: &mut Vec<Value>,
) -> Option<String> {
    match obj.get(key) {
        Some(Value::String(s)) if valid_dto_uuid(s) => Some(s.to_ascii_lowercase()),
        Some(Value::String(_)) => {
            errors.push(issue(key, "Invalid UUID"));
            None
        }
        other => {
            errors.push(issue(
                key,
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(other)
                ),
            ));
            None
        }
    }
}

pub(in crate::resources) fn revision_field(
    obj: &Map<String, Value>,
    key: &str,
    errors: &mut Vec<Value>,
) -> Option<i32> {
    match obj.get(key) {
        Some(Value::Number(n))
            if n.as_i64()
                .is_some_and(|v| (0..=i32::MAX as i64).contains(&v)) =>
        {
            n.as_i64().map(|v| v as i32)
        }
        other => {
            errors.push(issue(
                key,
                &format!(
                    "Invalid input: expected a non-negative integer, received {}",
                    type_name(other)
                ),
            ));
            None
        }
    }
}

pub(super) fn unique_violation(e: &sqlx::Error) -> bool {
    e.as_database_error()
        .and_then(|d| d.code())
        .is_some_and(|c| c == "23505")
}

static TS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$").unwrap());

/// A list position `{ts,id}` (last use, microseconds, then id) from an opened cursor.
pub(super) fn list_position(raw: &str) -> Option<(String, String)> {
    let v: Value = serde_json::from_str(raw).ok()?;
    let ts = v["ts"].as_str().filter(|s| TS.is_match(s))?;
    let id = v["id"]
        .as_str()
        .filter(|s| uuid::Uuid::try_parse(s).is_ok())?;
    Some((ts.into(), id.into()))
}

/// Cowork 14b: an `olderCursor` for this session's history read, sealed exactly as that read seals
/// it, so a window around one message can page back through the ordinary history.
pub(super) fn older_cursor(
    app: &App,
    tenant: &str,
    user: &str,
    session: &str,
    before: i32,
) -> String {
    app.cursors.seal(
        &messages::history_scope(tenant, user, session),
        &json!({ "before": before }).to_string(),
    )
}

/// A history position `{before}` (a message sequence) from an opened cursor.
pub(super) fn history_position(raw: &str) -> Option<i32> {
    let v: Value = serde_json::from_str(raw).ok()?;
    v["before"]
        .as_i64()
        .filter(|n| (2..=i32::MAX as i64).contains(n))
        .map(|n| n as i32)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obj(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn references_are_bounded_typed_and_distinct() {
        let mut errors = vec![];
        let id = "0B9E6A3C-1D2E-4F50-8A6B-7C8D9E0F1A2B";
        let ok = references(
            Some(&json!([{"kind":"task","id":id},{"kind":"run","id":id}])),
            &mut errors,
        );
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(ok[0], ("task".into(), id.to_ascii_lowercase()));
        assert_eq!(ok.len(), 2);
        for (bad, path) in [
            (json!([{"kind":"folder","id":id}]), "references.0.kind"),
            (json!([{"kind":"task","id":"x"}]), "references.0.id"),
            (json!([{"kind":"task","id":id,"name":"n"}]), "references.0"),
            (
                json!([{"kind":"task","id":id},{"kind":"task","id":id}]),
                "references.1",
            ),
            (json!("task"), "references"),
            (
                Value::Array(vec![json!({"kind":"task","id":id}); 11]),
                "references",
            ),
        ] {
            let mut errors = vec![];
            references(Some(&bad), &mut errors);
            assert!(
                errors.iter().any(|e| e["path"] == path),
                "{bad}: {errors:?}"
            );
        }
    }

    #[test]
    fn canonical_content_changes_with_body_or_references() {
        let id = "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b";
        let a = canonical("hello", &[("task".into(), id.into())]);
        assert_eq!(a, canonical("hello", &[("task".into(), id.into())]));
        assert_ne!(a, canonical("hello!", &[("task".into(), id.into())]));
        assert_ne!(a, canonical("hello", &[]));
        assert_ne!(a, canonical("hello", &[("run".into(), id.into())]));
    }

    #[test]
    fn body_must_hold_text_within_bounds() {
        let mut errors = vec![];
        assert_eq!(
            body_text(&obj(json!({"body":"  hi "})), 1, &mut errors),
            Some("  hi ")
        );
        assert!(errors.is_empty());
        for bad in [
            json!({"body":"   "}),
            json!({"body":1}),
            json!({}),
            json!({"body":"x".repeat(20_001)}),
        ] {
            let mut errors = vec![];
            body_text(&obj(bad.clone()), 1, &mut errors);
            assert!(!errors.is_empty(), "{bad}");
        }
        let mut errors = vec![];
        body_text(&obj(json!({"body":""})), 0, &mut errors);
        assert!(errors.is_empty(), "an empty draft is allowed");
    }

    #[test]
    fn positions_are_well_formed_or_refused() {
        let id = "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b";
        assert_eq!(
            list_position(&json!({"ts":"2026-12-07T10:00:00.123456Z","id":id}).to_string()),
            Some(("2026-12-07T10:00:00.123456Z".into(), id.into()))
        );
        assert_eq!(
            list_position(&json!({"ts":"yesterday","id":id}).to_string()),
            None
        );
        assert_eq!(
            list_position(&json!({"ts":"2026-12-07T10:00:00.123456Z","id":"x"}).to_string()),
            None
        );
        assert_eq!(history_position(r#"{"before":5}"#), Some(5));
        assert_eq!(history_position(r#"{"before":1}"#), None);
        assert_eq!(history_position(r#"{"before":"5"}"#), None);
        assert_eq!(history_position("nope"), None);
    }

    #[test]
    fn resolve_sql_scopes_every_kind() {
        let sql = resolve_sql("$1", "$2", "$3", "$4");
        assert!(sql.contains("o.company_id=$3"));
        assert_eq!(sql.matches("project_id=$4").count(), 3);
        assert!(!sql.contains('{'));
    }
}
