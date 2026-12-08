pub mod acp_registration;
pub mod admission;
pub mod agent_runs;
pub mod approvals;
pub mod artifact_derivatives;
pub mod artifact_edits;
pub mod artifact_workbench;
pub mod artifact_production;
pub mod artifacts;
pub mod assets;
pub mod assistant_proposals;
pub mod assistant_settings;
pub mod baselines;
pub mod blueprints;
pub mod briefs;
pub mod browser_sessions;
pub mod cancellation;
pub mod capabilities;
pub mod catalog;
mod change;
pub mod changes;
pub mod channels;
pub mod cli_inventory;
mod collation;
pub mod company_admission;
pub mod comparison_groups;
pub mod connections;
pub mod contract_evidence;
pub mod cowork;
pub mod credential_broker;
pub mod design_systems;
pub mod dispatch;
pub mod feedback;
pub mod file_batches;
pub mod file_starts;
pub mod folder_grants;
pub mod folder_intake;
pub mod git_changes;
pub mod gateway_pairing;
pub mod grants;
pub mod harness_certification;
pub mod impact;
pub mod incidents;
mod input;
mod integration_input;
pub mod invitations;
pub mod knowledge;
pub mod lifecycle;
pub mod mcp_intake;
pub mod membership;
pub mod merge_mode;
pub mod merge_policy;
pub mod model_capabilities;
pub mod model_keys;
pub mod monitor;
pub mod notifications;
pub mod objectives;
pub mod operations;
pub mod outcomes;
pub mod people;
pub mod plans;
pub mod pool;
pub mod portfolio;
pub mod profiles;
pub mod project_insights;
mod query;
pub mod readiness;
pub mod reconciliation;
pub mod release_policy;
pub mod releases;
pub mod repositories;
pub mod required_checks;
pub mod requirements;
pub mod review_questions;
pub mod routines;
pub mod run_mandates;
pub mod run_reviews;
pub mod runs;
pub mod runtime_config;
pub mod runtime_exposure;
pub mod search;
pub mod secrets;
pub mod service_credentials;
pub mod service_tokens;
pub mod sessions;
pub mod skills;
pub mod subscriptions;
pub mod task_coordinator;
pub mod task_dependencies;
pub mod tasks;
pub mod team_assignments;
pub mod team_mail;
pub mod team_seats;
pub mod trackers;
pub mod web_retrieval;
pub mod work_queue;
pub mod write;
use crate::http::Entity;
use crate::{
    App,
    http::{Problem, RequestId, parsed_uuid},
    identity::{actor, user_tx},
};
use axum::{
    extract::{Extension, Path, RawQuery, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{Postgres, Row, Transaction, postgres::PgRow};
use std::collections::HashMap;

type Tx = Transaction<'static, Postgres>;

async fn service_scope(mut tx: Tx, tenant: String) -> Result<TenantScope, Problem> {
    // An envelope naming no tenant of this deployment authenticates nothing: answer 401 before
    // any tenant context is set (DECISIONS.md, slice 21 follow-up). Migration 0017 raises 23503.
    let unknown = || Problem::UnauthorizedDetail("A valid run envelope is required.");
    let user: Option<String> =
        match sqlx::query_scalar("SELECT auth.service_principal($1::text::uuid)::text")
            .bind(&tenant)
            .fetch_one(&mut *tx)
            .await
        {
            Err(e) if e.as_database_error().and_then(|d| d.code()).as_deref() == Some("23503") => {
                return Err(unknown());
            }
            r => r?,
        };
    let user = user.ok_or_else(unknown)?;
    sqlx::query("SELECT set_config('app.user_id',$1,true),set_config('app.tenant_id',$2,true)")
        .bind(&user)
        .bind(&tenant)
        .execute(&mut *tx)
        .await?;
    Ok(TenantScope {
        tx,
        tenant,
        user,
        role: "service".into(),
    })
}

async fn ensure_company(tx: &mut Tx, key: &str) -> Result<(), Problem> {
    sqlx::query("SELECT 1 FROM companies WHERE id=$1::text::uuid")
        .bind(key)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    Ok(())
}

async fn active_member(tx: &mut Tx, key: &str, field: &str) -> Result<(), Problem> {
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM memberships WHERE user_id=$1::text::uuid AND state='active' AND role<>'service')",
    ).bind(key).fetch_one(&mut **tx).await?;
    if !active {
        return Err(Problem::ValidationDetail(
            format!("{field} must be an active member of this tenant."),
            json!([crate::tenants::issue(
                field,
                "not an active member of this tenant"
            )]),
        ));
    }
    Ok(())
}

fn valid_dto_uuid(s: &str) -> bool {
    parsed_uuid(s).is_some()
        || s == "00000000-0000-0000-0000-000000000000"
        || s == "ffffffff-ffff-ffff-ffff-ffffffffffff"
}

fn uuid_param(name: &'static str, value: &str) -> Result<String, Problem> {
    parsed_uuid(value).map(|u| u.to_string()).ok_or_else(|| {
        Problem::ValidationDetail(
            format!("{name} must be a UUID"),
            json!([{"path":name,"message":"must be a UUID"}]),
        )
    })
}

struct TenantScope {
    tx: Tx,
    tenant: String,
    user: String,
    role: String,
}

async fn scope(
    app: &App,
    headers: &HeaderMap,
    path_tenant: Option<&str>,
    action: &str,
) -> Result<TenantScope, Problem> {
    let (user, _) = actor(app, headers).await?;
    let tenant = match path_tenant {
        Some(s) => uuid_param("tenantId", s)?,
        None => uuid_param(
            "X-Tenant-Id",
            headers
                .get("x-tenant-id")
                .and_then(|h| h.to_str().ok())
                .filter(|s| !s.is_empty())
                .ok_or(Problem::TenantRequired)?,
        )?,
    };
    let mut ctx = member_scope(app, user, tenant, action).await?;
    caller_trace_context(&mut ctx.tx, headers).await?;
    Ok(ctx)
}

/// ADR-0200: a caller's `traceparent` and `X-Request-Id`, when well formed, are offered to the
/// database as links/attributes on the spans this request's decisions produce. They never become a
/// trace or span id and grant nothing; the database validates them again.
async fn caller_trace_context(tx: &mut Tx, headers: &HeaderMap) -> Result<(), Problem> {
    let traceparent = headers
        .get("traceparent")
        .and_then(|h| h.to_str().ok())
        .filter(|v| crate::trace_export::valid_traceparent(v));
    let request = headers
        .get("x-request-id")
        .and_then(|h| h.to_str().ok())
        .and_then(parsed_uuid)
        .map(|u| u.to_string());
    if traceparent.is_none() && request.is_none() {
        return Ok(());
    }
    sqlx::query(
        "SELECT set_config('app.caller_traceparent',$1,true),set_config('app.caller_request_id',$2,true)",
    )
    .bind(traceparent.unwrap_or(""))
    .bind(request.as_deref().unwrap_or(""))
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn member_scope(
    app: &App,
    user: String,
    tenant: String,
    action: &str,
) -> Result<TenantScope, Problem> {
    let mut tx = user_tx(app, &user).await?;
    let role: Option<String> = sqlx::query_scalar("SELECT auth.membership_role($1::text::uuid)")
        .bind(&tenant)
        .fetch_one(&mut *tx)
        .await?;
    let role = role
        .as_deref()
        .filter(|r| matches!(*r, "owner" | "admin" | "member" | "auditor"))
        .ok_or(Problem::Missing)?;
    if !aicos_authz::can(role, action) {
        return Err(Problem::Forbidden);
    }
    sqlx::query("SELECT set_config('app.tenant_id',$1,true)")
        .bind(&tenant)
        .execute(&mut *tx)
        .await?;
    Ok(TenantScope {
        tx,
        tenant,
        user,
        role: role.to_owned(),
    })
}

#[derive(Clone, Copy)]
enum Resource {
    Company,
    Project,
}
macro_rules! select_resource {
    ($($fragment:literal),+) => { concat!(r#"SELECT id::text, tenant_id::text, slug, name, status, version, created_at::text AS cursor_ts,
            to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created,
            to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated"#, $($fragment),+) };
}

impl Resource {
    fn action(self) -> &'static str {
        match self {
            Self::Company => "company.read",
            Self::Project => "project.read",
        }
    }
    fn id_field(self) -> &'static str {
        match self {
            Self::Company => "companyId",
            Self::Project => "projectId",
        }
    }
    fn item(self, row: &PgRow) -> Result<Value, Problem> {
        let id = row.try_get::<String, _>("id")?;
        let tenant = row.try_get::<String, _>("tenant_id")?;
        let mut value = json!({"id":id,"tenantId":tenant});
        if matches!(self, Self::Project) {
            value["companyId"] = json!(row.try_get::<String, _>("company_id")?);
        }
        value["slug"] = json!(row.try_get::<String, _>("slug")?);
        value["name"] = json!(row.try_get::<String, _>("name")?);
        if matches!(self, Self::Project) {
            value["description"] = json!(row.try_get::<String, _>("description")?);
        }
        value["status"] = json!(row.try_get::<String, _>("status")?);
        if matches!(self, Self::Project) {
            value["objectiveId"] = json!(row.try_get::<Option<String>, _>("objective_id")?);
        }
        value["version"] = json!(row.try_get::<i32, _>("version")?);
        value["createdAt"] = json!(row.try_get::<String, _>("created")?);
        value["updatedAt"] = json!(row.try_get::<String, _>("updated")?);
        Ok(value)
    }
}

#[derive(Deserialize, Serialize)]
struct Position {
    ts: String,
    id: String,
}
#[derive(Clone, Copy, PartialEq)]
enum PageKind {
    Standard,
    Invitations,
    Applications,
    DependencyCandidates,
    RequirementCandidates,
}
struct Page {
    subject: Option<String>,
    query: String,
    project: Option<String>,
    open: bool,
    limit: usize,
    cursor: Option<String>,
}
impl Page {
    fn parse(raw: &str, kind: PageKind) -> Result<Self, Problem> {
        let invitations = kind == PageKind::Invitations;
        let requirements = kind == PageKind::RequirementCandidates;
        let candidates = requirements || kind == PageKind::DependencyCandidates;
        let mut fields: HashMap<String, Vec<String>> = HashMap::new();
        let mut extras = Vec::new();
        for (key, value) in url::form_urlencoded::parse(raw.as_bytes()) {
            if !matches!(key.as_ref(), "limit" | "cursor")
                && !(invitations && key == "status")
                && !(kind == PageKind::Applications && key == "project")
                && !(candidates && key == "q")
                && !(requirements && key == "type")
                && !fields.contains_key(key.as_ref())
            {
                extras.push(json!(key).to_string());
            }
            fields
                .entry(key.into_owned())
                .or_default()
                .push(value.into_owned());
        }
        let mut errors = Vec::new();
        let mut subject = None;
        if requirements {
            match fields.get("type").map(Vec::as_slice) {
                Some([s]) if requirements::links::subject_lookup(s).is_some() => {
                    subject = Some(s.clone())
                }
                _ => errors.push(crate::tenants::issue(
                    "type",
                    requirements::links::SUBJECT_ERROR,
                )),
            }
        }
        let mut query = String::new();
        if candidates && let Some(values) = fields.get("q") {
            query = values[0].trim_matches(input::js_whitespace).to_owned();
            if values.len() != 1 {
                errors.push(crate::tenants::issue(
                    "q",
                    "Invalid input: expected string, received array",
                ));
            } else if query.chars().count() > 200 {
                errors.push(crate::tenants::issue(
                    "q",
                    "Too big: expected string to have <=200 characters",
                ));
            }
        }
        let mut open = false;
        if invitations && let Some(status) = fields.get("status") {
            open = status.len() == 1 && status[0] == "open";
            if !open {
                errors.push(json!({"path":"status","message":"Invalid input: expected \"open\""}));
            }
        }
        let cursor = fields.get("cursor").and_then(|values| {
            let s = &values[0];
            let message = if values.len() > 1 {
                Some("Invalid input: expected string, received array")
            } else if s.is_empty() {
                Some("Too small: expected string to have >=1 characters")
            } else if s.chars().count() > 512 {
                Some("Too big: expected string to have <=512 characters")
            } else {
                None
            };
            if let Some(m) = message {
                errors.push(json!({"path":"cursor","message":m}));
                None
            } else {
                Some(s.clone())
            }
        });
        let mut limit = match kind {
            PageKind::Invitations => 100,
            PageKind::DependencyCandidates | PageKind::RequirementCandidates => 20,
            _ => 25,
        };
        if let Some(v) = fields.get("limit") {
            let s = v[0].trim_matches(input::js_whitespace);
            let number = if v.len() != 1 {
                f64::NAN
            } else if s.is_empty() {
                0.0
            } else {
                js_number(s)
            };
            let msg = if number.is_nan() {
                Some("Invalid input: expected number, received NaN")
            } else if !number.is_finite() {
                Some("Invalid input: expected number, received number")
            } else if number.fract() != 0.0 {
                Some("Invalid input: expected int, received number")
            } else if number < 1.0 {
                Some("Too small: expected number to be >=1")
            } else if candidates && number > 50.0 {
                Some("Too big: expected number to be <=50")
            } else if number > 100.0 {
                Some("Too big: expected number to be <=100")
            } else {
                None
            };
            if let Some(m) = msg {
                errors.push(json!({"path":"limit","message":m}));
            } else {
                limit = number as usize;
            }
        }
        let mut project = None;
        if kind == PageKind::Applications
            && let Some(v) = fields.get("project")
        {
            if v.len() != 1 {
                errors.push(json!({"path":"project","message":"Invalid input: expected string, received array"}));
            } else if valid_dto_uuid(&v[0]) {
                project = Some(v[0].clone());
            } else {
                errors.push(json!({"path":"project","message":"Invalid UUID"}));
            }
        }
        if !extras.is_empty() {
            let label = if extras.len() == 1 { "key" } else { "keys" };
            errors.push(json!({"path":"(body)","message":format!("Unrecognized {label}: {}",extras.join(", "))}));
        }
        if !errors.is_empty() {
            return Err(Problem::InvalidInput(
                "Request validation failed",
                Value::Array(errors),
            ));
        }
        Ok(Self {
            subject,
            query,
            project,
            limit,
            cursor,
            open,
        })
    }
}

fn js_number(s: &str) -> f64 {
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(v) = s.strip_prefix(prefix) {
            return u64::from_str_radix(v, radix)
                .map(|n| n as f64)
                .unwrap_or(f64::NAN);
        }
    }
    s.parse().unwrap_or(f64::NAN)
}

async fn get(
    app: &App,
    headers: &HeaderMap,
    resource: Resource,
    id: &str,
) -> Result<Response, Problem> {
    let TenantScope { mut tx, .. } = scope(app, headers, None, resource.action()).await?;
    let id = uuid_param(resource.id_field(), id)?;
    let item = lookup(&mut tx, resource, &id).await?;
    let version = item["version"].as_i64().ok_or(Problem::Internal)?;
    tx.commit().await?;
    Ok(([(header::ETAG, format!("\"{version}\""))], Entity(item)).into_response())
}

async fn lookup(tx: &mut Tx, resource: Resource, id: &str) -> Result<Value, Problem> {
    let query = match resource {
        Resource::Company => select_resource!(" FROM companies WHERE id=$1::text::uuid"),
        Resource::Project => select_resource!(
            ", company_id::text, description, objective_id::text FROM projects WHERE id=$1::text::uuid"
        ),
    };
    let row = sqlx::query(query)
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    resource.item(&row)
}

async fn list(
    app: &App,
    headers: &HeaderMap,
    resource: Resource,
    parent: &str,
    query: &str,
) -> Result<Response, Problem> {
    let path_tenant = match resource {
        Resource::Company => Some(parent),
        Resource::Project => None,
    };
    let TenantScope { mut tx, tenant, .. } =
        scope(app, headers, path_tenant, resource.action()).await?;
    let page = Page::parse(query, PageKind::Standard)?;
    let (scope, parent) = match resource {
        Resource::Company => (format!("companies:{tenant}"), tenant),
        Resource::Project => {
            let company = uuid_param("companyId", parent)?;
            (format!("projects:{tenant}:{company}"), company)
        }
    };
    let after: Option<Position> = page
        .cursor
        .map(|token| {
            app.cursors
                .open(&scope, &token)
                .and_then(|s| serde_json::from_str(&s).ok())
                .ok_or(Problem::Cursor)
        })
        .transpose()?;
    if matches!(resource, Resource::Project) {
        let visible: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM companies WHERE id=$1::text::uuid)")
                .bind(&parent)
                .fetch_one(&mut *tx)
                .await?;
        if !visible {
            return Err(Problem::Missing);
        }
    }
    let sql = match resource {
        Resource::Company => select_resource!(
            " FROM companies WHERE tenant_id=$1::text::uuid
            AND ($2::text IS NULL OR (created_at,id)>($2::text::timestamptz,$3::text::uuid))
            ORDER BY created_at,id LIMIT $4"
        ),
        Resource::Project => select_resource!(
            ", company_id::text, description, objective_id::text
            FROM projects WHERE company_id=$1::text::uuid
            AND ($2::text IS NULL OR (created_at,id)>($2::text::timestamptz,$3::text::uuid))
            ORDER BY created_at,id LIMIT $4"
        ),
    };
    let rows = sqlx::query(sql)
        .bind(parent)
        .bind(after.as_ref().map(|p| &p.ts))
        .bind(after.as_ref().map(|p| &p.id))
        .bind((page.limit + 1) as i64)
        .fetch_all(&mut *tx)
        .await?;
    tx.commit().await?;
    let items = rows
        .iter()
        .take(page.limit)
        .map(|r| resource.item(r))
        .collect::<Result<Vec<_>, _>>()?;
    let next = if rows.len() > page.limit {
        let last = &rows[page.limit - 1];
        let pos = Position {
            ts: last.try_get("cursor_ts")?,
            id: last.try_get("id")?,
        };
        Some(app.cursors.seal(
            &scope,
            &serde_json::to_string(&pos).map_err(|_| Problem::Internal)?,
        ))
    } else {
        None
    };
    Ok(Entity(json!({"items":items,"nextCursor":next})).into_response())
}

pub async fn company(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    headers: HeaderMap,
    Path(key): Path<String>,
) -> Response {
    get(&app, &headers, Resource::Company, &key)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
pub async fn project(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    headers: HeaderMap,
    Path(key): Path<String>,
) -> Response {
    get(&app, &headers, Resource::Project, &key)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
pub async fn companies(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    headers: HeaderMap,
    Path(key): Path<String>,
    RawQuery(query): RawQuery,
) -> Response {
    list(
        &app,
        &headers,
        Resource::Company,
        &key,
        query.as_deref().unwrap_or_default(),
    )
    .await
    .unwrap_or_else(|e| e.response(&id))
}
pub async fn projects(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    headers: HeaderMap,
    Path(key): Path<String>,
    RawQuery(query): RawQuery,
) -> Response {
    list(
        &app,
        &headers,
        Resource::Project,
        &key,
        query.as_deref().unwrap_or_default(),
    )
    .await
    .unwrap_or_else(|e| e.response(&id))
}

fn sha256(code: &str) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, code.as_bytes()).as_ref())
    )
}
