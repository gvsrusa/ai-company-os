//! Detected CLI configuration: the opt-in, installation-authenticated metadata reader.
//!
//! - `PUT /v1/worker-pools/{pool}/installations/{installation}/mcp-config-intake`: an owner or
//!   admin opts one enrolled installation in (or out) of reporting MCP configuration metadata.
//! - `POST /v1/worker-pools/installations/{installation}/mcp-config`: one sanitized report, from
//!   the live credential of exactly that installation (never the shared pool token). Entries name
//!   a fixed source, a name, the transport and an endpoint origin and path, and say only whether
//!   a command, environment or headers exist; never their contents or a host path.
//! - `GET CO/mcp-intake/sources`: the company's installations and whether each has a fresh,
//!   opted-in observation that a preview may read now.
//!
//! Detection grants no CLI execution authority and creates nothing: a preview of a fresh
//! observation goes through the same review and apply as pasted JSON.
use super::{conflict, iso};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{
        change::Change, ensure_company, input, pool::consume, scope, uuid_param, valid_dto_uuid,
    },
    tenants::{issue, type_name},
};
use axum::{
    extract::{ConnectInfo, Extension, Path, Request, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};
use sqlx::Row;
use std::net::SocketAddr;

const SOURCES: [&str; 4] = [
    "claude_code_user",
    "claude_code_project",
    "cursor_user",
    "vscode_user",
];
const TRANSPORTS: [&str; 5] = ["streamable_http", "sse", "stdio", "websocket", "unknown"];
const MAX_SEQUENCE: i64 = 9_007_199_254_740_991;

pub(super) struct Report {
    report_id: String,
    sequence: i64,
    observed_at: String,
    expires_in: i32,
    entries: Value,
}

fn valid_name(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}

/// An endpoint origin and path only: no credentials, query, fragment or unusual characters.
fn valid_endpoint(s: &str) -> bool {
    url::Url::parse(s).is_ok_and(|u| {
        matches!(u.scheme(), "http" | "https")
            && u.host_str().is_some_and(|h| {
                h.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-.".contains(&b))
            })
            && u.username().is_empty()
            && u.password().is_none()
            && u.query().is_none()
            && u.fragment().is_none()
            && !s.contains('?')
            && !s.contains('#')
            && s.len() <= 760
            && u.path()
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._~!$&'()*+,;=:@%/-".contains(&b))
    })
}

fn entry(i: usize, v: &Value, errors: &mut Vec<Value>) {
    let path = format!("entries.{i}");
    let Some(o) = v.as_object() else {
        errors.push(issue(&path, "Expected an object"));
        return;
    };
    input::check_keys(
        o,
        &[
            "source",
            "name",
            "transport",
            "endpoint",
            "hasCommand",
            "hasEnv",
            "hasHeaders",
        ],
        errors,
    );
    let at = |k: &str| format!("{path}.{k}");
    if !o
        .get("source")
        .and_then(Value::as_str)
        .is_some_and(|s| SOURCES.contains(&s))
    {
        errors.push(issue(&at("source"), "Unknown source"));
    }
    if !o
        .get("name")
        .and_then(Value::as_str)
        .is_some_and(valid_name)
    {
        errors.push(issue(&at("name"), "must match /^[A-Za-z0-9_.-]{1,64}$/"));
    }
    if !o
        .get("transport")
        .and_then(Value::as_str)
        .is_some_and(|s| TRANSPORTS.contains(&s))
    {
        errors.push(issue(&at("transport"), "Unknown transport"));
    }
    match o.get("endpoint") {
        Some(Value::Null) => {}
        Some(Value::String(s)) if valid_endpoint(s) => {}
        v => errors.push(issue(
            &at("endpoint"),
            &format!(
                "must be an http(s) origin and path without credentials or query, received {}",
                type_name(v)
            ),
        )),
    }
    for k in ["hasCommand", "hasEnv", "hasHeaders"] {
        if !o.get(k).is_some_and(Value::is_boolean) {
            errors.push(issue(&at(k), "Expected a boolean"));
        }
    }
}

pub(super) fn validate(obj: &Map<String, Value>) -> Result<Report, Vec<Value>> {
    let mut errors = Vec::new();
    input::check_keys(
        obj,
        &[
            "reportId",
            "sequence",
            "observedAt",
            "expiresInSeconds",
            "entries",
        ],
        &mut errors,
    );
    let report_id = obj.get("reportId").and_then(Value::as_str);
    if !report_id.is_some_and(valid_dto_uuid) {
        errors.push(issue("reportId", "Invalid UUID"));
    }
    let sequence = obj.get("sequence").and_then(Value::as_i64);
    if !sequence.is_some_and(|s| (1..=MAX_SEQUENCE).contains(&s)) {
        errors.push(issue("sequence", "Expected a positive integer"));
    }
    let observed_at = obj.get("observedAt").and_then(Value::as_str);
    if !observed_at.is_some_and(|v| {
        v.len() <= 40 && v.contains('T') && chrono::DateTime::parse_from_rfc3339(v).is_ok()
    }) {
        errors.push(issue("observedAt", "Invalid ISO datetime"));
    }
    let expires_in = obj.get("expiresInSeconds").and_then(Value::as_i64);
    if !expires_in.is_some_and(|e| (60..=3600).contains(&e)) {
        errors.push(issue(
            "expiresInSeconds",
            "Expected an integer from 60 to 3600",
        ));
    }
    let entries = obj.get("entries");
    match entries.and_then(Value::as_array) {
        Some(list) if list.len() <= 50 => {
            for (i, v) in list.iter().enumerate() {
                entry(i, v, &mut errors);
            }
            if entries.is_some_and(|e| e.to_string().len() > 16384) {
                errors.push(issue("entries", "must be at most 16384 bytes"));
            }
        }
        _ => errors.push(issue(
            "entries",
            &format!("Expected 0 to 50 entries, received {}", type_name(entries)),
        )),
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    Ok(Report {
        report_id: report_id.unwrap_or_default().to_owned(),
        sequence: sequence.unwrap_or_default(),
        observed_at: observed_at.unwrap_or_default().to_owned(),
        expires_in: expires_in.unwrap_or_default() as i32,
        entries: entries.cloned().unwrap_or_default(),
    })
}

pub(super) async fn report(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(installation): Path<String>,
    req: Request,
) -> Response {
    record(&app, peer, &installation, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn record(
    app: &App,
    peer: SocketAddr,
    installation: &str,
    req: Request,
) -> Result<Response, Problem> {
    consume(&app.pools.addresses, &peer.ip().to_string())?;
    let (digest, _) = app.pools.credential(req.headers())?;
    let installation = uuid_param("installationId", installation)?;
    consume(&app.pools.pools, &format!("mcp-config:{installation}"))?;
    let report = validate(input::object(&req)?).map_err(input::invalid)?;
    let row = sqlx::query(concat!(
        "SELECT outcome,
            to_char(received_at AT TIME ZONE 'UTC',",
        iso!(),
        ") AS received,
            to_char(expires_at AT TIME ZONE 'UTC',",
        iso!(),
        ") AS expires
           FROM auth.worker_installation_mcp_config_report($1,$2::text::uuid,$3::text::uuid,$4,
                $5::text::timestamptz,$6,$7::text::jsonb)"
    ))
    .bind(&digest)
    .bind(&installation)
    .bind(&report.report_id)
    .bind(report.sequence)
    .bind(&report.observed_at)
    .bind(report.expires_in)
    .bind(report.entries.to_string())
    .fetch_optional(&app.db)
    .await?
    .ok_or(Problem::PoolUnauthorized)?;
    match row.try_get::<&str, _>("outcome")? {
        outcome @ ("recorded" | "duplicate") => Ok(Entity(json!({
            "reportId": report.report_id,
            "sequence": report.sequence,
            "outcome": outcome,
            "receivedAt": row.try_get::<&str, _>("received")?,
            "expiresAt": row.try_get::<&str, _>("expires")?,
        }))
        .into_response()),
        "mismatch" => Err(conflict(
            "installation_mismatch",
            "This credential is not this installation's: an installation reports only its own MCP configuration, and the shared pool token reports none. Nothing was recorded.",
        )),
        "not_opted_in" => Err(conflict(
            "mcp_intake_not_opted_in",
            "This installation is not opted in to report MCP configuration. Nothing was recorded.",
        )),
        "conflict" => Err(conflict(
            "mcp_config_report_conflict",
            "This installation already recorded a different MCP configuration report under this report ID; nothing was recorded.",
        )),
        "out_of_order" => Err(conflict(
            "mcp_config_out_of_order",
            "This installation already recorded an MCP configuration report with this or a later sequence; nothing was recorded.",
        )),
        "invalid_time" => Err(input::invalid(vec![issue(
            "observedAt",
            "must not be in the future or more than 10 minutes old",
        )])),
        _ => Err(input::invalid(vec![issue(
            "entries",
            "The report is outside the accepted bounds",
        )])),
    }
}

pub(super) async fn opt_in(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((pool, installation)): Path<(String, String)>,
    req: Request,
) -> Response {
    set_opt_in(&app, &id, pool, installation, req)
        .await
        .unwrap_or_else(|e: Problem| e.response(&id))
}

async fn set_opt_in(
    app: &App,
    id: &RequestId,
    pool: String,
    installation: String,
    req: Request,
) -> Result<Response, Problem> {
    {
        let mut ctx = scope(app, req.headers(), None, "integration.manage").await?;
        let pool = uuid_param("poolId", &pool)?;
        let installation = uuid_param("installationId", &installation)?;
        let enabled = input::required_boolean(&req, "enabled")?;
        let row = sqlx::query(
            "SELECT i.company_id::text, i.status FROM worker_installations i
              WHERE i.pool_id=$1::text::uuid AND i.id=$2::text::uuid FOR UPDATE",
        )
        .bind(&pool)
        .bind(&installation)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        if enabled && row.try_get::<&str, _>("status")? != "active" {
            return Err(Problem::ResourceConflict("This installation is revoked."));
        }
        let company: String = row.try_get("company_id")?;
        sqlx::query(
            "INSERT INTO mcp_config_intake_optins (tenant_id,company_id,pool_id,installation_id,enabled,changed_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid)
             ON CONFLICT (tenant_id,installation_id)
             DO UPDATE SET enabled=EXCLUDED.enabled, changed_by=EXCLUDED.changed_by, changed_at=now()",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&pool)
        .bind(&installation)
        .bind(enabled)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
        let metadata = json!({"poolId":pool,"enabled":enabled});
        let mut payload = metadata.clone();
        payload["id"] = json!(installation);
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: &installation,
            kind: "worker_installation",
            version: 1,
        }
        .record(
            &mut ctx.tx,
            "worker_installation.mcp_config_intake_set",
            "WorkerInstallationMcpConfigIntakeSet",
            metadata,
            payload,
        )
        .await?;
        ctx.tx.commit().await?;
        Ok(
            Entity(json!({"poolId":pool,"installationId":installation,"enabled":enabled}))
                .into_response(),
        )
    }
}

pub(super) async fn sources(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "integration.manage").await?;
        let company = uuid_param("companyId", &company)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let rows = sqlx::query(concat!("SELECT p.id::text AS pool_id, p.name AS pool_name, i.id::text AS installation_id,
               i.status AS inst_status, p.status AS pool_status, coalesce(o.enabled,false) AS opted_in,
               r.report_id::text AS report_id, coalesce(r.expires_at>now(),false) AS fresh,
               coalesce(jsonb_array_length(r.entries),0) AS entries,
               to_char(r.received_at AT TIME ZONE 'UTC',", iso!(), ") AS received,
               to_char(r.expires_at AT TIME ZONE 'UTC',", iso!(), ") AS expires
             FROM worker_installations i
             JOIN worker_pools p ON p.tenant_id=i.tenant_id AND p.id=i.pool_id
             LEFT JOIN mcp_config_intake_optins o ON o.tenant_id=i.tenant_id AND o.installation_id=i.id
             LEFT JOIN LATERAL (SELECT * FROM installation_mcp_config_reports r
                                 WHERE r.tenant_id=i.tenant_id AND r.installation_id=i.id
                                 ORDER BY r.sequence DESC LIMIT 1) r ON true
             WHERE p.company_id=$1::text::uuid
             ORDER BY p.name, i.created_at"))
        .bind(&company)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let items = rows
            .iter()
            .map(|r| -> Result<Value, Problem> {
                let active = r.try_get::<&str, _>("inst_status")? == "active"
                    && r.try_get::<&str, _>("pool_status")? == "active";
                let opted = r.try_get::<bool, _>("opted_in")?;
                let has = r.try_get::<Option<&str>, _>("report_id")?.is_some();
                let fresh = r.try_get::<bool, _>("fresh")?;
                let state = match (active, opted, has, fresh) {
                    (false, ..) => "revoked",
                    (_, false, ..) => "not_opted_in",
                    (_, _, false, _) => "never_reported",
                    (_, _, _, false) => "stale",
                    _ => "fresh",
                };
                Ok(json!({
                    "poolId": r.try_get::<&str, _>("pool_id")?,
                    "poolName": r.try_get::<&str, _>("pool_name")?,
                    "installationId": r.try_get::<&str, _>("installation_id")?,
                    "state": state,
                    "optedIn": opted,
                    "entryCount": if has { json!(r.try_get::<i32, _>("entries")?) } else { Value::Null },
                    "receivedAt": r.try_get::<Option<&str>, _>("received")?,
                    "expiresAt": r.try_get::<Option<&str>, _>("expires")?,
                }))
            })
            .collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok(Entity(json!({"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(entries: Value) -> Map<String, Value> {
        json!({"reportId":"6f1d6c1e-7a51-4c4b-9a43-6a8ab0c0d0e1","sequence":1,
               "observedAt":"2026-12-07T10:00:00.000Z","expiresInSeconds":600,"entries":entries})
        .as_object()
        .unwrap()
        .clone()
    }
    fn e(endpoint: Value) -> Value {
        json!({"source":"claude_code_user","name":"docs","transport":"streamable_http",
               "endpoint":endpoint,"hasCommand":false,"hasEnv":false,"hasHeaders":false})
    }

    #[test]
    fn accepts_sanitized_metadata_only() {
        assert!(validate(&body(json!([e(json!("https://a.example/mcp"))]))).is_ok());
        assert!(validate(&body(json!([]))).is_ok());
        for bad in [
            e(json!("https://u:p@a.example/mcp")),
            e(json!("https://a.example/mcp?token=x")),
            e(json!("file:///Users/me/.claude.json")),
            json!({"source":"claude_code_user","name":"docs","transport":"stdio","endpoint":null,
                   "hasCommand":true,"hasEnv":false,"hasHeaders":false,"command":"npx docs"}),
            json!({"source":"/home/me/.cursor/mcp.json","name":"docs","transport":"stdio",
                   "endpoint":null,"hasCommand":true,"hasEnv":false,"hasHeaders":false}),
            json!({"source":"claude_code_user","name":"../../etc","transport":"stdio",
                   "endpoint":null,"hasCommand":true,"hasEnv":false,"hasHeaders":false}),
        ] {
            assert!(validate(&body(json!([bad.clone()]))).is_err(), "{bad}");
        }
        let many: Vec<Value> = (0..51).map(|_| e(Value::Null)).collect();
        assert!(validate(&body(json!(many))).is_err());
    }
}
