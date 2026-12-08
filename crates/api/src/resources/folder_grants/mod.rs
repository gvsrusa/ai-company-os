//! ADR-0219: private folder roots registered by an enrolled installation, project read grants,
//! bounded reads answered only by the root's installation, and task pins of a reviewed revision.
//! Host paths never reach the platform; file bytes are relayed to the asker's browser only when
//! the deployment declares an approved private path, and are never stored or logged.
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
/// An installation is online when it was seen within the pool's offline window.
macro_rules! online {
    () => {
        "interval '120 seconds'"
    };
}
mod grants;
mod pins;
mod reads;
mod roots;
use super::{Tx, input, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::Extension,
    routing::{get, post, put},
};
use serde_json::{Map, Value, json};
use sqlx::Row;
use std::{
    collections::{HashMap, VecDeque},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/worker-pools/installations/{installation_id}/folder-roots/{root_handle}",
            put(roots::register),
        )
        .route(
            "/v1/worker-pools/installations/{installation_id}/folder-reads/lease",
            post(reads::lease),
        )
        .route(
            "/v1/worker-pools/installations/{installation_id}/folder-reads/{read_id}/renew",
            post(reads::report).layer(Extension(reads::Action::Renew)),
        )
        .route(
            "/v1/worker-pools/installations/{installation_id}/folder-reads/{read_id}/result",
            post(reads::report).layer(Extension(reads::Action::Complete)),
        )
        .route(
            "/v1/worker-pools/installations/{installation_id}/folder-reads/{read_id}/fail",
            post(reads::report).layer(Extension(reads::Action::Fail)),
        )
        .route("/v1/companies/{company_id}/folder-roots", get(roots::list))
        .route("/v1/projects/{project_id}/folder-grants", get(grants::list))
        .route(
            "/v1/projects/{project_id}/folder-grants/{root_handle}",
            put(grants::grant).delete(grants::revoke),
        )
        .route(
            "/v1/projects/{project_id}/folder-grants/{root_handle}/reads",
            post(reads::request),
        )
        .route("/v1/folder-reads/{read_id}", get(reads::get))
        .route(
            "/v1/tasks/{task_id}/folder-pins",
            post(pins::create).get(pins::list),
        )
}

/// A preview shows at most this many bytes of UTF-8 text.
pub(crate) const PREVIEW_BYTES: usize = 65536;

// ------------------------------------------------------------------ private delivery path

/// How file bytes reach the authorized browser. `api-relay`: the operator declared the API
/// process an approved private path; previews pass through its memory only (never the database,
/// logs or activity), for the asker, for 5 minutes. `none`: previews are refused before anything
/// is requested from the installation. Development and test default to `api-relay`.
pub(crate) fn delivery() -> &'static str {
    static MODE: LazyLock<&'static str> =
        LazyLock::new(
            || match std::env::var("FOLDER_PREVIEW_DELIVERY").as_deref() {
                Ok("api-relay") => "api-relay",
                Ok(_) => "none",
                Err(_) => {
                    if matches!(
                        std::env::var("NODE_ENV").as_deref(),
                        Ok("development" | "test")
                    ) {
                        "api-relay"
                    } else {
                        "none"
                    }
                }
            },
        );
    *MODE
}

pub(crate) fn preview_available() -> bool {
    delivery() == "api-relay"
}

struct Relay {
    items: HashMap<String, (Instant, String)>,
    order: VecDeque<String>,
}
static RELAY: LazyLock<Mutex<Relay>> = LazyLock::new(|| {
    Mutex::new(Relay {
        items: HashMap::new(),
        order: VecDeque::new(),
    })
});
const RELAY_TTL: Duration = Duration::from_secs(300);
const RELAY_ITEMS: usize = 256;

fn relay_put(read: &str, text: String) {
    let mut r = RELAY.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    r.items
        .retain(|_, (at, _)| now.duration_since(*at) < RELAY_TTL);
    while r.items.len() >= RELAY_ITEMS {
        let Some(old) = r.order.pop_front() else {
            break;
        };
        r.items.remove(&old);
    }
    let items = std::mem::take(&mut r.items);
    r.order.retain(|k| items.contains_key(k));
    r.items = items;
    r.order.push_back(read.to_owned());
    r.items.insert(read.to_owned(), (now, text));
}

fn relay_get(read: &str) -> Option<String> {
    let r = RELAY.lock().unwrap_or_else(|e| e.into_inner());
    r.items
        .get(read)
        .filter(|(at, _)| at.elapsed() < RELAY_TTL)
        .map(|(_, t)| t.clone())
}

// ------------------------------------------------------------------ shared reads

/// A root handle is an opaque UUID.
fn handle_param(value: &str) -> Result<String, Problem> {
    uuid_param("rootHandle", value)
}

fn strict(obj: &Map<String, Value>, keys: &[&str], errors: &mut Vec<Value>) {
    input::check_keys(obj, keys, errors);
}

fn string_field<'a>(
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

fn uuid_field(obj: &Map<String, Value>, field: &str, errors: &mut Vec<Value>) -> Option<String> {
    let s = string_field(obj, field, errors)?;
    match crate::http::parsed_uuid(s) {
        Some(u) => Some(u.to_string()),
        None => {
            errors.push(issue(field, "Invalid UUID"));
            None
        }
    }
}

fn digest_field(obj: &Map<String, Value>, field: &str, errors: &mut Vec<Value>) -> Option<String> {
    let s = string_field(obj, field, errors)?;
    if input::content_digest(s) {
        Some(s.to_owned())
    } else {
        errors.push(issue(field, "Expected sha256:<64 lowercase hex>"));
        None
    }
}

/// The state of an installation-backed root as a person sees it now.
fn root_state(status: &str, installation_status: &str) -> &'static str {
    match (status, installation_status) {
        ("replaced", _) => "replaced",
        (_, "revoked") => "installation_revoked",
        _ => "active",
    }
}

async fn project_company(tx: &mut Tx, project: &str) -> Result<String, Problem> {
    sqlx::query_scalar("SELECT company_id::text FROM projects WHERE id=$1::text::uuid")
        .bind(project)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)
}

/// The active root with this handle in the company, as visible to the caller (members see only
/// roots granted to a project), with its installation.
async fn active_root(
    tx: &mut Tx,
    company: &str,
    handle: &str,
) -> Result<Option<sqlx::postgres::PgRow>, Problem> {
    Ok(sqlx::query(concat!(
        "SELECT f.id::text, f.handle::text, f.label, f.generation, f.pool_id::text,
                f.installation_id::text, i.status AS installation_status,
                coalesce(i.last_seen_at > now() - ",
        online!(),
        ", false) AS online
           FROM folder_roots f
           JOIN worker_installations i ON i.tenant_id = f.tenant_id AND i.id = f.installation_id
          WHERE f.company_id=$1::text::uuid AND f.handle=$2::text::uuid AND f.status='active'"
    ))
    .bind(company)
    .bind(handle)
    .fetch_optional(&mut **tx)
    .await?)
}

fn ok_json(body: Value) -> axum::response::Response {
    use axum::response::IntoResponse;
    Entity(body).into_response()
}

fn respond(
    id: &RequestId,
    result: Result<axum::response::Response, Problem>,
) -> axum::response::Response {
    result.unwrap_or_else(|p| p.response(id))
}

fn read_problem(code: &'static str, detail: &str) -> Problem {
    Problem::CodedConflict(code, detail.to_owned(), None)
}

fn installation_required() -> Problem {
    Problem::Refused(
        axum::http::StatusCode::FORBIDDEN,
        "installation_required",
        "Only an enrolled installation's own credential registers folders or answers folder reads; the shared pool token cannot.".into(),
    )
}

fn wrong_installation() -> Problem {
    Problem::CodedConflict(
        "installation_mismatch",
        "This is another installation's folder or read; only that installation registers or answers it. Nothing changed.".into(),
        None,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_keeps_the_latest_items_and_forgets_the_oldest() {
        for i in 0..(RELAY_ITEMS + 3) {
            relay_put(&format!("read-{i}"), format!("text {i}"));
        }
        assert_eq!(relay_get("read-0"), None);
        assert_eq!(
            relay_get(&format!("read-{}", RELAY_ITEMS + 2)).as_deref(),
            Some(format!("text {}", RELAY_ITEMS + 2).as_str())
        );
        let r = RELAY.lock().unwrap();
        assert!(r.items.len() <= RELAY_ITEMS);
        assert_eq!(r.items.len(), r.order.len());
    }

    #[test]
    fn root_state_names_replacement_and_revocation() {
        assert_eq!(root_state("active", "active"), "active");
        assert_eq!(root_state("replaced", "active"), "replaced");
        assert_eq!(root_state("active", "revoked"), "installation_revoked");
    }
}
