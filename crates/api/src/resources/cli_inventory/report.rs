//! `POST /v1/worker-pools/installations/{installation_id}/cli-inventory`: one inventory report,
//! accepted only from the live credential of that exact installation. Tenant, company and pool
//! come from the credential (`auth.worker_installation_cli_report`), never from the body.
use super::CATALOG;
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{input, pool::consume, uuid_param, valid_dto_uuid},
    tenants::{issue, type_name},
};
use axum::{
    extract::{ConnectInfo, Extension, Path, Request, State},
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};
use sqlx::Row;
use std::net::SocketAddr;

const STATUSES: [&str; 5] = [
    "detected",
    "missing",
    "timedOut",
    "unsupportedProbe",
    "failed",
];
const FAILURES: [&str; 5] = [
    "nonZeroExit",
    "unrecognizedOutput",
    "outputTooLarge",
    "notExecutable",
    "spawnFailed",
];
const MAX_SEQUENCE: i64 = 9_007_199_254_740_991;

pub(super) struct Report {
    report_id: String,
    sequence: i64,
    observed_at: String,
    expires_in: i32,
    observations: Value,
}

/// A parsed version: starts with a digit, then letters, digits and `. + _ -`, at most 64.
fn valid_version(v: &str) -> bool {
    (1..=64).contains(&v.len())
        && v.as_bytes()[0].is_ascii_digit()
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".+_-".contains(&b))
}

fn valid_sha(v: &str) -> bool {
    v.strip_prefix("sha256:").is_some_and(|h| {
        h.len() == 64
            && h.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// An RFC 3339 date-time with a time zone (`z.iso.datetime({ offset: true })`).
fn valid_timestamp(v: &str) -> bool {
    v.len() <= 40 && v.contains('T') && chrono::DateTime::parse_from_rfc3339(v).is_ok()
}

fn nullable<'a>(
    o: &'a Map<String, Value>,
    path: &str,
    key: &str,
    valid: impl Fn(&str) -> bool,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    match o.get(key) {
        Some(Value::Null) => None,
        Some(Value::String(s)) if valid(s) => Some(s),
        v => {
            errors.push(issue(
                &format!("{path}.{key}"),
                &format!("Invalid value: received {}", type_name(v)),
            ));
            None
        }
    }
}

fn observation(i: usize, v: &Value, errors: &mut Vec<Value>) -> Option<String> {
    let path = format!("observations.{i}");
    let Some(o) = v.as_object() else {
        errors.push(issue(&path, "Expected an object"));
        return None;
    };
    let before = errors.len();
    input::check_keys(
        o,
        &["probe", "status", "version", "executableSha256", "failure"],
        errors,
    );
    let probe = o.get("probe").and_then(Value::as_str);
    if !probe.is_some_and(|p| CATALOG.iter().any(|(id, _)| *id == p)) {
        errors.push(issue(&format!("{path}.probe"), "Unknown probe"));
    }
    let status = o.get("status").and_then(Value::as_str);
    if !status.is_some_and(|s| STATUSES.contains(&s)) {
        errors.push(issue(&format!("{path}.status"), "Unknown status"));
    }
    let version = nullable(o, &path, "version", valid_version, errors);
    let sha = nullable(o, &path, "executableSha256", valid_sha, errors);
    let failure = nullable(o, &path, "failure", |f| FAILURES.contains(&f), errors);
    if errors.len() > before {
        return None;
    }
    let status = status.unwrap_or_default();
    let rule = match status {
        "detected" if version.is_none() || sha.is_none() => {
            Some("a detection carries the version and the executable digest")
        }
        "detected" if failure.is_some() => Some("a detection has no failure"),
        s if s != "detected" && version.is_some() => Some("only a detection carries a version"),
        "failed" if failure.is_none() => Some("a failed probe says why"),
        s if s != "failed" && s != "detected" && failure.is_some() => {
            Some("only a failed probe has a failure")
        }
        "missing" | "unsupportedProbe" if sha.is_some() => Some("nothing was found to fingerprint"),
        _ => None,
    };
    if let Some(rule) = rule {
        errors.push(issue(&path, rule));
        return None;
    }
    probe.map(str::to_owned)
}

/// The report as the contract (`CliInventoryReport`) describes it, or the validation issues.
pub(super) fn validate(obj: &Map<String, Value>) -> Result<Report, Vec<Value>> {
    let mut errors = Vec::new();
    input::check_keys(
        obj,
        &[
            "reportId",
            "sequence",
            "observedAt",
            "expiresInSeconds",
            "observations",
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
    if !observed_at.is_some_and(valid_timestamp) {
        errors.push(issue("observedAt", "Invalid ISO datetime"));
    }
    let expires_in = obj.get("expiresInSeconds").and_then(Value::as_i64);
    if !expires_in.is_some_and(|e| (60..=3600).contains(&e)) {
        errors.push(issue(
            "expiresInSeconds",
            "Expected an integer from 60 to 3600",
        ));
    }
    let observations = obj.get("observations");
    match observations.and_then(Value::as_array) {
        Some(list) if (1..=CATALOG.len()).contains(&list.len()) => {
            let mut seen = Vec::new();
            for (i, v) in list.iter().enumerate() {
                if let Some(probe) = observation(i, v, &mut errors) {
                    if seen.contains(&probe) {
                        errors.push(issue("observations", "one observation per probe"));
                    }
                    seen.push(probe);
                }
            }
        }
        _ => errors.push(issue(
            "observations",
            &format!(
                "Expected 1 to {} observations, received {}",
                CATALOG.len(),
                type_name(observations)
            ),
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
        observations: observations.cloned().unwrap_or_default(),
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
    consume(&app.pools.pools, &format!("cli-inventory:{installation}"))?;
    let report = validate(input::object(&req)?).map_err(input::invalid)?;
    let row = sqlx::query(
        r#"SELECT outcome,
            to_char(received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS received,
            to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires
           FROM auth.worker_installation_cli_report($1,$2::text::uuid,$3::text::uuid,$4,
                $5::text::timestamptz,$6,$7::text::jsonb)"#,
    )
    .bind(&digest)
    .bind(&installation)
    .bind(&report.report_id)
    .bind(report.sequence)
    .bind(&report.observed_at)
    .bind(report.expires_in)
    .bind(report.observations.to_string())
    .fetch_optional(&app.db)
    .await?
    .ok_or(Problem::PoolUnauthorized)?;
    let outcome: &str = row.try_get("outcome")?;
    match outcome {
        "recorded" | "duplicate" => Ok(Entity(json!({
            "reportId": report.report_id,
            "sequence": report.sequence,
            "outcome": outcome,
            "receivedAt": row.try_get::<&str, _>("received")?,
            "expiresAt": row.try_get::<&str, _>("expires")?,
        }))
        .into_response()),
        "mismatch" => Err(Problem::CodedConflict(
            "installation_mismatch",
            "This credential is not this installation's: an installation reports only its own CLI inventory, and the shared pool token reports none. Nothing was recorded.".into(),
            None,
        )),
        "conflict" => Err(Problem::CodedConflict(
            "cli_inventory_report_conflict",
            "This installation already recorded a different CLI inventory report under this report ID; nothing was recorded.".into(),
            None,
        )),
        "out_of_order" => Err(Problem::CodedConflict(
            "cli_inventory_out_of_order",
            "This installation already recorded a CLI inventory report with this or a later sequence; nothing was recorded. Send a new report with a higher sequence.".into(),
            None,
        )),
        "invalid_time" => Err(input::invalid(vec![issue(
            "observedAt",
            "must not be in the future or more than 10 minutes old",
        )])),
        _ => Err(input::invalid(vec![issue(
            "observations",
            "The report is outside the accepted bounds",
        )])),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obs(probe: &str, status: &str, version: Value, sha: Value, failure: Value) -> Value {
        json!({"probe":probe,"status":status,"version":version,"executableSha256":sha,"failure":failure})
    }
    fn sha() -> Value {
        json!(format!("sha256:{}", "a".repeat(64)))
    }
    fn body(observations: Value) -> Map<String, Value> {
        json!({
            "reportId": "6f1d6c1e-7a51-4c4b-9a43-6a8ab0c0d0e1",
            "sequence": 1_765_100_000_000_i64,
            "observedAt": "2026-12-07T10:00:00.000Z",
            "expiresInSeconds": 1800,
            "observations": observations,
        })
        .as_object()
        .unwrap()
        .clone()
    }

    #[test]
    fn accepts_a_bounded_report() {
        let r = validate(&body(json!([
            obs("codex", "detected", json!("0.172.0"), sha(), Value::Null),
            obs(
                "claude_code",
                "missing",
                Value::Null,
                Value::Null,
                Value::Null
            ),
            obs(
                "hermes",
                "unsupportedProbe",
                Value::Null,
                Value::Null,
                Value::Null
            ),
            obs(
                "gemini_cli",
                "failed",
                Value::Null,
                sha(),
                json!("unrecognizedOutput")
            ),
            obs(
                "openclaw",
                "timedOut",
                Value::Null,
                Value::Null,
                Value::Null
            ),
        ])))
        .ok()
        .unwrap();
        assert_eq!(r.expires_in, 1800);
        assert_eq!(r.sequence, 1_765_100_000_000);
    }

    #[test]
    fn refuses_claims_it_cannot_make() {
        let bad = [
            // A detection without the executable digest, or with a failure.
            obs(
                "codex",
                "detected",
                json!("1.0.0"),
                Value::Null,
                Value::Null,
            ),
            obs(
                "codex",
                "detected",
                json!("1.0.0"),
                sha(),
                json!("nonZeroExit"),
            ),
            // A version without a detection; a failure without saying why.
            obs("codex", "missing", json!("1.0.0"), Value::Null, Value::Null),
            obs("codex", "failed", Value::Null, Value::Null, Value::Null),
            // Untrusted metadata: raw output, paths, control characters, unknown probes or keys.
            obs(
                "codex",
                "detected",
                json!("codex-cli 1.0.0"),
                sha(),
                Value::Null,
            ),
            obs(
                "codex",
                "detected",
                json!("1.0.0\u{1b}[31m"),
                sha(),
                Value::Null,
            ),
            obs(
                "codex",
                "detected",
                json!("/usr/bin/codex"),
                sha(),
                Value::Null,
            ),
            obs("aider", "missing", Value::Null, Value::Null, Value::Null),
            obs("codex", "missing", Value::Null, sha(), Value::Null),
            obs("codex", "certified", Value::Null, Value::Null, Value::Null),
            json!({"probe":"codex","status":"missing","version":null,"executableSha256":null,"failure":null,"eligible":true}),
            json!({"probe":"codex","status":"detected","version":"1.0.0","executableSha256":"sha256:XYZ","failure":null}),
        ];
        for b in bad {
            assert!(validate(&body(json!([b.clone()]))).is_err(), "{b}");
        }
        // One observation per probe, at most the catalog, at least one.
        let m = obs("codex", "missing", Value::Null, Value::Null, Value::Null);
        assert!(validate(&body(json!([m.clone(), m.clone()]))).is_err());
        assert!(validate(&body(json!([]))).is_err());
        assert!(validate(&body(json!(vec![m; 6]))).is_err());
    }

    #[test]
    fn refuses_out_of_bounds_envelopes() {
        let ok = json!([obs(
            "codex",
            "missing",
            Value::Null,
            Value::Null,
            Value::Null
        )]);
        for (key, value) in [
            ("sequence", json!(0)),
            ("sequence", json!(9_007_199_254_740_992_i64)),
            ("sequence", json!(1.5)),
            ("expiresInSeconds", json!(59)),
            ("expiresInSeconds", json!(86_400)),
            ("observedAt", json!("yesterday")),
            ("observedAt", json!("2026-12-07 10:00:00Z")),
            ("reportId", json!("r-1")),
            ("certified", json!(true)),
        ] {
            let mut b = body(ok.clone());
            b.insert(key.into(), value);
            assert!(validate(&b).is_err(), "{key}");
        }
    }
}
