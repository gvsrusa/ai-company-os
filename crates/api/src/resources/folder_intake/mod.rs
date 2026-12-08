//! ADR-0219 addendum (Cowork 09b): send files to a granted root's installation and navigate every
//! root granted to a project. A person declares the files of an intake (name, observed type, size,
//! digest); each file's bytes then pass through the deployment's approved private path (the API
//! process's memory, never the database or logs) to the root's installation, which verifies and
//! pins them in its own private state. Saving to the project folder or copying between roots is a
//! separate reviewed file batch (ADR-0226) of `import` / `copy` operations.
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
mod explorer;
mod intakes;
mod save;
mod transport;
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
use std::{
    collections::{HashMap, VecDeque},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

pub fn router() -> Router<App> {
    let job = "/v1/worker-pools/installations/{installation_id}/folder-intake-jobs";
    Router::new()
        .route(
            "/v1/worker-pools/installations/{installation_id}/folder-capabilities",
            put(transport::capabilities),
        )
        .route(&format!("{job}/lease"), post(transport::lease))
        .route(
            &format!("{job}/{{transfer_id}}/renew"),
            post(transport::report).layer(Extension(transport::Action::Renew)),
        )
        .route(
            &format!("{job}/{{transfer_id}}/result"),
            post(transport::report).layer(Extension(transport::Action::Complete)),
        )
        .route(
            &format!("{job}/{{transfer_id}}/fail"),
            post(transport::report).layer(Extension(transport::Action::Fail)),
        )
        .route(
            &format!("{job}/{{transfer_id}}/content"),
            get(transport::fetch).put(transport::deliver),
        )
        .route(
            "/v1/projects/{project_id}/folder-intakes/preview",
            post(intakes::preview),
        )
        .route(
            "/v1/projects/{project_id}/folder-intakes",
            post(intakes::create),
        )
        .route(
            "/v1/projects/{project_id}/folder-explorer",
            get(explorer::explore),
        )
        .route(
            "/v1/projects/{project_id}/folder-transfers",
            post(save::copy),
        )
        .route("/v1/folder-intakes/{intake_id}", get(intakes::get))
        .route(
            "/v1/folder-intakes/{intake_id}/items/{item_id}/content",
            put(intakes::upload),
        )
        .route(
            "/v1/folder-intakes/{intake_id}/items/{item_id}/downloads",
            post(intakes::download),
        )
        .route("/v1/folder-intakes/{intake_id}/save", post(save::save))
        .route(
            "/v1/folder-intake-transfers/{transfer_id}",
            get(intakes::transfer),
        )
        .route(
            "/v1/folder-intake-transfers/{transfer_id}/content",
            get(intakes::content),
        )
}

// ------------------------------------------------------------------ limits

/// At most this many files in one intake.
pub(crate) const ITEMS: usize = 20;
/// At most this many bytes in one file (the installation's capture limit).
pub(crate) const ITEM_BYTES: u64 = 16 * 1024 * 1024;
/// At most this many bytes in one intake.
pub(crate) const TOTAL_BYTES: u64 = 64 * 1024 * 1024;
/// At most this many path components in a file name.
pub(crate) const DEPTH: usize = 8;

// ------------------------------------------------------------------ private delivery path

/// Bytes move only on an approved private path (ADR-0219 `FOLDER_PREVIEW_DELIVERY=api-relay`).
fn delivery() -> &'static str {
    if super::folder_grants::preview_available() {
        "available"
    } else {
        "unavailable"
    }
}

struct Relay {
    items: HashMap<String, (Instant, Vec<u8>)>,
    order: VecDeque<String>,
    bytes: usize,
}
static RELAY: LazyLock<Mutex<Relay>> = LazyLock::new(|| {
    Mutex::new(Relay {
        items: HashMap::new(),
        order: VecDeque::new(),
        bytes: 0,
    })
});
const RELAY_TTL: Duration = Duration::from_secs(300);
/// The relay never holds more than this; a send beyond it is refused, never evicts another's.
const RELAY_BYTES: usize = 128 * 1024 * 1024;

impl Relay {
    fn forget_expired(&mut self) {
        let now = Instant::now();
        let mut freed = 0;
        self.items.retain(|_, (at, b)| {
            let keep = now.duration_since(*at) < RELAY_TTL;
            if !keep {
                freed += b.len();
            }
            keep
        });
        self.bytes -= freed;
        let items = &self.items;
        self.order.retain(|k| items.contains_key(k));
    }
}

/// Holds `bytes` for `key` for 5 minutes; false when the relay is full.
fn relay_put(key: &str, bytes: Vec<u8>) -> bool {
    let mut r = RELAY.lock().unwrap_or_else(|e| e.into_inner());
    r.forget_expired();
    if let Some((_, old)) = r.items.remove(key) {
        r.bytes -= old.len();
        r.order.retain(|k| k != key);
    }
    if r.bytes + bytes.len() > RELAY_BYTES {
        return false;
    }
    r.bytes += bytes.len();
    r.order.push_back(key.to_owned());
    r.items.insert(key.to_owned(), (Instant::now(), bytes));
    true
}

fn relay_get(key: &str) -> Option<Vec<u8>> {
    let r = RELAY.lock().unwrap_or_else(|e| e.into_inner());
    r.items
        .get(key)
        .filter(|(at, _)| at.elapsed() < RELAY_TTL)
        .map(|(_, b)| b.clone())
}

fn relay_has(key: &str) -> bool {
    let r = RELAY.lock().unwrap_or_else(|e| e.into_inner());
    r.items
        .get(key)
        .is_some_and(|(at, _)| at.elapsed() < RELAY_TTL)
}

fn relay_drop(key: &str) {
    let mut r = RELAY.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, old)) = r.items.remove(key) {
        r.bytes -= old.len();
    }
    r.order.retain(|k| k != key);
}

fn upload_key(transfer: &str) -> String {
    format!("up:{transfer}")
}
fn download_key(transfer: &str) -> String {
    format!("down:{transfer}")
}

// ------------------------------------------------------------------ shared helpers

fn sha(bytes: &[u8]) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, bytes))
    )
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

fn uuid_value(v: Option<&Value>, field: &str, errors: &mut Vec<Value>) -> Option<String> {
    match v.and_then(Value::as_str).and_then(crate::http::parsed_uuid) {
        Some(u) => Some(u.to_string()),
        None => {
            errors.push(issue(field, "Invalid UUID"));
            None
        }
    }
}

fn digest_ok(s: &str) -> bool {
    input::content_digest(s)
}

/// A relative path inside a root (the database applies the same rule).
fn path_ok(p: &str) -> bool {
    super::file_batches::valid_path(p)
}

/// A directory inside a root; '' is the root itself.
fn directory_ok(p: &str) -> bool {
    p.is_empty() || path_ok(p)
}

fn join(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_owned()
    } else {
        format!("{dir}/{name}")
    }
}

fn base(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn title_ok(t: &str) -> bool {
    (1..=120).contains(&t.chars().count()) && t.trim() == t && !t.chars().any(char::is_control)
}

fn idempotency_key(headers: &HeaderMap) -> Result<String, Problem> {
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

/// What the installation's worker reported it can do (nothing when it never reported).
async fn capabilities(tx: &mut Tx, installation: &str) -> Result<Vec<String>, Problem> {
    Ok(sqlx::query_scalar(
        "SELECT capabilities FROM folder_installation_capabilities WHERE installation_id = $1::text::uuid",
    )
    .bind(installation)
    .fetch_optional(&mut **tx)
    .await?
    .unwrap_or_default())
}

fn coded(code: &'static str, detail: &str) -> Problem {
    Problem::CodedConflict(code, detail.to_owned(), None)
}

fn unsupported(what: &str) -> Problem {
    coded(
        "folder_worker_unsupported",
        &format!(
            "The folder's installation runs a worker that does not support {what}; update it. Nothing was requested."
        ),
    )
}

fn unavailable() -> Problem {
    coded(
        "folder_intake_unavailable",
        "This deployment has no approved private path for file bytes, so nothing was sent to or requested from the installation.",
    )
}

fn installation_required() -> Problem {
    Problem::Refused(
        StatusCode::FORBIDDEN,
        "installation_required",
        "Only an enrolled installation's own credential moves intake bytes; the shared pool token cannot.".into(),
    )
}

fn wrong_installation() -> Problem {
    coded(
        "installation_mismatch",
        "This is another installation's transfer; only that installation answers it. Nothing changed.",
    )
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

/// Reads a raw request body of at most `limit` bytes.
async fn body_bytes(body: axum::body::Body, limit: u64) -> Result<Vec<u8>, Problem> {
    match axum::body::to_bytes(body, limit as usize + 1).await {
        Ok(b) if b.len() as u64 <= limit => Ok(b.to_vec()),
        Ok(_) => Err(Problem::LargeBody),
        Err(_) => Err(Problem::LargeBody),
    }
}

/// The root a project may use now: its active read grant of an active root.
struct GrantedRoot {
    root: String,
    handle: String,
    label: String,
    generation: i32,
    installation: String,
    pool: String,
    grant: String,
    grant_version: i32,
    installation_active: bool,
    online: bool,
}

async fn granted_root(
    tx: &mut Tx,
    project: &str,
    handle: &str,
) -> Result<Option<GrantedRoot>, Problem> {
    let row = sqlx::query(
        "SELECT f.id::text AS root, f.handle::text, f.label, f.generation, f.installation_id::text,
                f.pool_id::text, g.id::text AS grant_id, g.version, i.status = 'active' AS active,
                coalesce(i.last_seen_at > now() - interval '120 seconds', false) AS online
           FROM project_folder_grants g
           JOIN projects p ON p.tenant_id = g.tenant_id AND p.id = g.project_id
           JOIN folder_roots f ON f.tenant_id = g.tenant_id AND f.id = g.root_id
                              AND f.company_id = p.company_id
           JOIN worker_installations i ON i.tenant_id = f.tenant_id AND i.id = f.installation_id
          WHERE g.project_id = $1::text::uuid AND f.handle = $2::text::uuid
            AND g.revoked_at IS NULL AND f.status = 'active'",
    )
    .bind(project)
    .bind(handle)
    .fetch_optional(&mut **tx)
    .await?;
    row.map(|r| {
        Ok(GrantedRoot {
            root: r.try_get("root")?,
            handle: r.try_get("handle")?,
            label: r.try_get("label")?,
            generation: r.try_get("generation")?,
            installation: r.try_get("installation_id")?,
            pool: r.try_get("pool_id")?,
            grant: r.try_get("grant_id")?,
            grant_version: r.try_get("version")?,
            installation_active: r.try_get("active")?,
            online: r.try_get("online")?,
        })
    })
    .transpose()
}

async fn project_company(tx: &mut Tx, project: &str) -> Result<String, Problem> {
    sqlx::query_scalar("SELECT company_id::text FROM projects WHERE id=$1::text::uuid")
        .bind(project)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)
}

/// The project's stage grant of the root, when it is in force now (ADR-0226).
async fn stage_grant(
    tx: &mut Tx,
    project: &str,
    root: &str,
) -> Result<Option<(String, i32)>, Problem> {
    Ok(sqlx::query_as(
        "SELECT g.id::text, g.version FROM project_folder_write_grants g
          WHERE g.project_id=$1::text::uuid AND g.root_id=$2::text::uuid AND g.capability='stage'
            AND public.file_batch_grant_current(g.tenant_id, g.id, g.version, 'stage')",
    )
    .bind(project)
    .bind(root)
    .fetch_optional(&mut **tx)
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_refuses_past_its_capacity_and_forgets_on_drop() {
        assert!(relay_put("t-a", vec![1; 10]));
        assert_eq!(relay_get("t-a").as_deref(), Some(&[1u8; 10][..]));
        assert!(relay_put("t-a", vec![2; 5]));
        assert_eq!(relay_get("t-a").as_deref(), Some(&[2u8; 5][..]));
        assert!(!relay_put("t-big", vec![0; RELAY_BYTES + 1]));
        relay_drop("t-a");
        assert!(!relay_has("t-a"));
        let r = RELAY.lock().unwrap();
        assert_eq!(r.items.len(), r.order.len());
        assert_eq!(
            r.bytes,
            r.items.values().map(|(_, b)| b.len()).sum::<usize>()
        );
    }

    #[test]
    fn paths_join_under_a_directory() {
        assert_eq!(join("", "a.md"), "a.md");
        assert_eq!(join("docs/in", "a.md"), "docs/in/a.md");
        assert!(directory_ok(""));
        assert!(directory_ok("docs"));
        assert!(!directory_ok("../x"));
        assert!(!directory_ok("/abs"));
        assert_eq!(base("a/b/c.txt"), "c.txt");
    }

    #[test]
    fn titles_are_bounded_and_trimmed() {
        assert!(title_ok("Save notes"));
        assert!(!title_ok(" padded"));
        assert!(!title_ok(""));
        assert!(!title_ok("tab\there"));
    }
}
