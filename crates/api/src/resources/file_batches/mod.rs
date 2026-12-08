//! ADR-0226: reviewed file batches. An owner or admin opts one installation in as a dedicated
//! host and grants a project `stage` and `publish` separately for one of its roots; a project
//! writer proposes a batch of move, merge and delete operations; the root's installation stages
//! it (digests only reach the platform) and, after review, publishes exactly the selected and
//! confirmed operations, with a per-path receipt for each. Customer bytes and host paths never
//! reach the platform.
mod batches;
pub(crate) mod duplicates;
mod jobs;
mod write;
use super::{Tx, input, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::Extension,
    http::{HeaderMap, StatusCode},
    routing::{get, post, put},
};
use serde_json::{Map, Value, json};
use sqlx::Row;
use std::sync::LazyLock;

pub fn router() -> Router<App> {
    let job = "/v1/worker-pools/installations/{installation_id}/file-batch-jobs";
    Router::new()
        .route(&format!("{job}/lease"), post(jobs::lease))
        .route(
            &format!("{job}/{{attempt_id}}/renew"),
            post(jobs::report).layer(Extension(jobs::Action::Renew)),
        )
        .route(
            &format!("{job}/{{attempt_id}}/receipts"),
            post(jobs::report).layer(Extension(jobs::Action::Receipt)),
        )
        .route(
            &format!("{job}/{{attempt_id}}/result"),
            post(jobs::report).layer(Extension(jobs::Action::Complete)),
        )
        .route(
            &format!("{job}/{{attempt_id}}/fail"),
            post(jobs::report).layer(Extension(jobs::Action::Fail)),
        )
        .route(
            "/v1/companies/{company_id}/folder-write",
            get(write::settings),
        )
        .route(
            "/v1/companies/{company_id}/folder-write/installations/{installation_id}",
            put(write::opt_in),
        )
        .route(
            "/v1/projects/{project_id}/folder-grants/{root_handle}/write/{capability}",
            put(write::grant).delete(write::revoke),
        )
        .route(
            "/v1/projects/{project_id}/folder-grants/{root_handle}/file-batches",
            post(batches::stage),
        )
        .route(
            "/v1/companies/{company_id}/file-batches",
            get(batches::list),
        )
        .route("/v1/file-batches/{batch_id}", get(batches::get))
        .route(
            "/v1/file-batches/{batch_id}/publish",
            post(batches::publish),
        )
        .route(
            "/v1/file-batches/{batch_id}/reconcile",
            post(batches::reconcile),
        )
        .route(
            "/v1/file-batches/{batch_id}/discard",
            post(batches::discard),
        )
        .merge(duplicates::router())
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
pub(crate) use iso;

/// Whether this deployment may change customer roots at all. Write-back is **not yet qualified**
/// for production (ADR-0226): it needs `FOLDER_WRITE_BACK=enabled` there, and defaults to enabled
/// only in development and test, where it runs against an enrolled, controlled worktree.
pub(crate) fn write_back_available() -> bool {
    static ON: LazyLock<bool> =
        LazyLock::new(|| match std::env::var("FOLDER_WRITE_BACK").as_deref() {
            Ok("enabled") => true,
            Ok(_) => false,
            Err(_) => matches!(
                std::env::var("NODE_ENV").as_deref(),
                Ok("development" | "test")
            ),
        });
    *ON
}

fn availability() -> &'static str {
    if write_back_available() {
        "available"
    } else {
        "unavailable"
    }
}

pub(crate) fn unavailable() -> Problem {
    coded(
        "folder_write_unavailable",
        "Write-back to private folders is not qualified on this deployment; nothing was staged or published.",
    )
}

pub(crate) fn coded(code: &'static str, detail: &str) -> Problem {
    Problem::CodedConflict(code, detail.to_owned(), None)
}

pub(crate) fn grant_required(capability: &str) -> Problem {
    Problem::Refused(
        StatusCode::FORBIDDEN,
        "folder_write_grant_required",
        format!(
            "This project has no current {capability} grant for this folder; an owner or admin grants it. Nothing changed."
        ),
    )
}

pub(crate) fn installation_required() -> Problem {
    Problem::Refused(
        StatusCode::FORBIDDEN,
        "installation_required",
        "Only an enrolled installation's own credential answers file batches; the shared pool token cannot.".into(),
    )
}

pub(crate) fn wrong_installation() -> Problem {
    coded(
        "installation_mismatch",
        "This is another installation's attempt; only that installation answers it. Nothing changed.",
    )
}

fn handle_param(value: &str) -> Result<String, Problem> {
    uuid_param("rootHandle", value)
}

pub(crate) fn string_field<'a>(
    obj: &'a Map<String, Value>,
    field: &str,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    let v = obj.get(field);
    let s = v.and_then(Value::as_str);
    if s.is_none() {
        errors.push(issue(
            field,
            &format!("Invalid input: expected string, received {}", type_name(v)),
        ));
    }
    s
}

pub(crate) fn uuid_field(
    obj: &Map<String, Value>,
    field: &str,
    errors: &mut Vec<Value>,
) -> Option<String> {
    let s = string_field(obj, field, errors)?;
    match crate::http::parsed_uuid(s) {
        Some(u) => Some(u.to_string()),
        None => {
            errors.push(issue(field, "Invalid UUID"));
            None
        }
    }
}

/// A relative path inside a root, as `public.file_batch_path_ok` accepts it.
pub(crate) fn valid_path(p: &str) -> bool {
    (1..=300).contains(&p.len())
        && !p.starts_with('/')
        && !p.ends_with('/')
        && p.split('/').all(|c| !c.is_empty() && c != "." && c != "..")
        && !p.chars().any(|c| c.is_control() || c == '\\')
}

pub(crate) fn idempotency_key(headers: &HeaderMap) -> Result<String, Problem> {
    let key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if (8..=128).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    {
        Ok(key.to_owned())
    } else {
        Err(Problem::InvalidInput(
            "Idempotency-Key is required: 8-128 characters of [A-Za-z0-9._:-].",
            json!([{"path":"Idempotency-Key","message":"required"}]),
        ))
    }
}

async fn project_company(tx: &mut Tx, project: &str) -> Result<String, Problem> {
    sqlx::query_scalar("SELECT company_id::text FROM projects WHERE id=$1::text::uuid")
        .bind(project)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)
}

/// The active root with this handle in the company, as visible to the caller.
async fn active_root(
    tx: &mut Tx,
    company: &str,
    handle: &str,
) -> Result<Option<sqlx::postgres::PgRow>, Problem> {
    Ok(sqlx::query(
        "SELECT f.id::text, f.label, f.generation, f.pool_id::text, f.installation_id::text,
                i.status AS installation_status,
                coalesce((SELECT w.enabled FROM folder_write_installations w
                           WHERE w.tenant_id = f.tenant_id AND w.installation_id = f.installation_id),
                         false) AS dedicated
           FROM folder_roots f
           JOIN worker_installations i ON i.tenant_id = f.tenant_id AND i.id = f.installation_id
          WHERE f.company_id=$1::text::uuid AND f.handle=$2::text::uuid AND f.status='active'",
    )
    .bind(company)
    .bind(handle)
    .fetch_optional(&mut **tx)
    .await?)
}

pub(crate) fn respond(
    id: &RequestId,
    result: Result<axum::response::Response, Problem>,
) -> axum::response::Response {
    result.unwrap_or_else(|p| p.response(id))
}

pub(crate) fn ok_json(body: Value) -> axum::response::Response {
    use axum::response::IntoResponse;
    Entity(body).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_match_the_database_rule() {
        for ok in ["a.csv", "folder/2026/a.csv", "a b/c d.txt", "x..y"] {
            assert!(valid_path(ok), "{ok}");
        }
        for bad in [
            "", "/abs", "a/", "a//b", "../x", "a/./b", "a/../b", ".", "a\\b", "a\nb",
        ] {
            assert!(!valid_path(bad), "{bad:?}");
        }
        assert!(!valid_path(&"x".repeat(301)));
    }
}
