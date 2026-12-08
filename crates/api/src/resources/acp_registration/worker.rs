//! The installation's side of ACP registration, with its own live credential (never the shared
//! pool token): `GET …/installations/{id}/acp-registrations` lists the executable path of each
//! unrevoked registration's current revision; `POST …/installations/{id}/acp-resolutions`
//! reports what it found there (resolved with its SHA-256, missing, not executable, failed).
//! Resolution is metadata only; the agent is never started for it. Tenant, company, pool and
//! installation come from the credential (`auth.worker_acp_*`), never from the body.
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{input, pool::consume, uuid_param},
    tenants::issue,
};
use axum::{
    extract::{ConnectInfo, Extension, Path, Request, State},
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};
use sqlx::Row;
use std::net::SocketAddr;

const MISMATCH: &str = "This credential is not this installation's: an installation resolves only its own ACP registrations, and the shared pool token resolves none. Nothing was recorded.";

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(installation): Path<String>,
    req: Request,
) -> Response {
    let result = async move {
        consume(&app.pools.addresses, &peer.ip().to_string())?;
        let (digest, _) = app.pools.credential(req.headers())?;
        let installation = uuid_param("installationId", &installation)?;
        consume(&app.pools.pools, &format!("acp-registrations:{installation}"))?;
        let rows = sqlx::query(
            "SELECT outcome, registration_id::text AS registration, revision, executable_path
               FROM auth.worker_acp_registrations($1, $2::text::uuid)",
        )
        .bind(&digest)
        .bind(&installation)
        .fetch_all(&app.db)
        .await?;
        let Some(first) = rows.first() else {
            return Err(Problem::PoolUnauthorized);
        };
        if first.try_get::<&str, _>("outcome")? == "mismatch" {
            return Err(Problem::CodedConflict(
                "installation_mismatch",
                MISMATCH.into(),
                None,
            ));
        }
        let mut registrations = Vec::new();
        for r in &rows {
            if let Some(reg) = r.try_get::<Option<&str>, _>("registration")? {
                registrations.push(json!({
                    "registrationId": reg,
                    "revision": r.try_get::<i32, _>("revision")?,
                    "executablePath": r.try_get::<&str, _>("executable_path")?,
                }));
            }
        }
        Ok(Entity(json!({"registrations": registrations})).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

struct Report {
    registration: String,
    revision: i64,
    status: String,
    sha: Option<String>,
    observed: String,
}

fn validate(o: &Map<String, Value>) -> Result<Report, Vec<Value>> {
    let mut errors = Vec::new();
    input::check_keys(
        o,
        &["registrationId", "revision", "status", "executableSha256", "observedAt"],
        &mut errors,
    );
    let registration = o
        .get("registrationId")
        .and_then(Value::as_str)
        .and_then(|s| uuid_param("registrationId", s).ok());
    if registration.is_none() {
        errors.push(issue("registrationId", "must be a UUID"));
    }
    let revision = input::positive_integer(o.get("revision"), "revision", &mut errors);
    let status = o.get("status").and_then(Value::as_str);
    if !status.is_some_and(|s| ["resolved", "missing", "notExecutable", "failed"].contains(&s)) {
        errors.push(issue(
            "status",
            "Invalid option: expected one of \"resolved\"|\"missing\"|\"notExecutable\"|\"failed\"",
        ));
    }
    let sha = match o.get("executableSha256") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if input::content_digest(s) => Some(s.clone()),
        _ => {
            errors.push(issue("executableSha256", "must be a sha256: digest or null"));
            None
        }
    };
    if (status == Some("resolved")) != sha.is_some() {
        errors.push(issue(
            "executableSha256",
            "only a resolved executable has a digest, and it always does",
        ));
    }
    let observed = o
        .get("observedAt")
        .and_then(Value::as_str)
        .filter(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok());
    if observed.is_none() {
        errors.push(issue("observedAt", "must be an ISO 8601 timestamp"));
    }
    match (registration, revision, status, observed) {
        (Some(registration), Some(revision), Some(status), Some(observed)) if errors.is_empty() => {
            Ok(Report {
                registration,
                revision,
                status: status.to_owned(),
                sha,
                observed: observed.to_owned(),
            })
        }
        _ => Err(errors),
    }
}

pub(super) async fn resolution(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(installation): Path<String>,
    req: Request,
) -> Response {
    let result = async move {
        consume(&app.pools.addresses, &peer.ip().to_string())?;
        let (digest, _) = app.pools.credential(req.headers())?;
        let installation = uuid_param("installationId", &installation)?;
        consume(&app.pools.pools, &format!("acp-resolutions:{installation}"))?;
        let r = validate(input::object(&req)?).map_err(input::invalid)?;
        let row = sqlx::query(
            r#"SELECT outcome,
                to_char(received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS received,
                to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires
               FROM auth.worker_acp_resolution($1, $2::text::uuid, $3::text::uuid, $4, $5, $6,
                    $7::text::timestamptz)"#,
        )
        .bind(&digest)
        .bind(&installation)
        .bind(&r.registration)
        .bind(i32::try_from(r.revision).unwrap_or(i32::MAX))
        .bind(&r.status)
        .bind(r.sha.as_deref())
        .bind(&r.observed)
        .fetch_optional(&app.db)
        .await?
        .ok_or(Problem::PoolUnauthorized)?;
        match row.try_get::<&str, _>("outcome")? {
            "recorded" => Ok(Entity(json!({
                "registrationId": r.registration,
                "revision": r.revision,
                "outcome": "recorded",
                "receivedAt": row.try_get::<&str, _>("received")?,
                "expiresAt": row.try_get::<&str, _>("expires")?,
            }))
            .into_response()),
            "mismatch" => Err(Problem::CodedConflict(
                "installation_mismatch",
                MISMATCH.into(),
                None,
            )),
            "unknown_registration" | "stale_revision" => Err(Problem::CodedConflict(
                "acp_resolution_stale",
                "This installation has no unrevoked ACP registration with this ID at this revision (it was repaired, revoked or is another installation's). List the registrations again; nothing was recorded.".into(),
                None,
            )),
            "invalid_time" => Err(input::invalid(vec![issue(
                "observedAt",
                "must not be in the future or more than 10 minutes old",
            )])),
            _ => Err(input::invalid(vec![issue(
                "(body)",
                "The resolution is outside the accepted bounds",
            )])),
        }
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
