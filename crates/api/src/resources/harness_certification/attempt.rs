//! `POST /v1/worker-pools/{pool_id}/installations/{installation_id}/harness-certification/attempts`
//! (owner/admin, optional `Idempotency-Key`): one certification attempt of the Codex CLI binary
//! the installation currently detects, in one mode. The version and digest in the body are the
//! detection the person reviewed; any other current detection (or none) answers 412 and records
//! nothing. The attempt is decided on the prerequisite checks, and is recorded as `refused`: live
//! execution stays disabled until the queue 2a and 2b proofs exist, so nothing is executed,
//! dispatched, reserved or charged, and the database accepts no other outcome from the API.
use super::{
    ADAPTER, ADAPTER_PROBE, ADAPTER_VERSION, Inventory, LIVE_DISABLED, PROTOCOL_VERSION, Snapshot,
    TRANSPORT, attempt_columns, attempt_json,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{change, input, scope, uuid_param},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};

struct Body {
    mode: String,
    version: String,
    sha: String,
}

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

/// `HarnessAttemptRequest`, strictly.
fn validate(o: &Map<String, Value>) -> Result<Body, Vec<Value>> {
    let mut errors = Vec::new();
    input::check_keys(
        o,
        &["probe", "mode", "binaryVersion", "executableSha256"],
        &mut errors,
    );
    if o.get("probe").and_then(Value::as_str) != Some(ADAPTER_PROBE) {
        errors.push(issue("probe", "Invalid input: expected \"codex\""));
    }
    let mode = o.get("mode").and_then(Value::as_str);
    if !mode.is_some_and(|m| super::MODES.contains(&m)) {
        errors.push(issue("mode", "Invalid option: expected \"readOnly\""));
    }
    let version = o.get("binaryVersion").and_then(Value::as_str);
    if !version.is_some_and(valid_version) {
        errors.push(issue("binaryVersion", "Invalid version"));
    }
    let sha = o.get("executableSha256").and_then(Value::as_str);
    if !sha.is_some_and(valid_sha) {
        errors.push(issue("executableSha256", "Invalid executable digest"));
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    Ok(Body {
        mode: mode.unwrap_or_default().to_owned(),
        version: version.unwrap_or_default().to_owned(),
        sha: sha.unwrap_or_default().to_owned(),
    })
}

/// The stable code of the first unmet check (the refusal's reason names it).
fn refusal_code(check: &str) -> &'static str {
    match check {
        "installationActive" => "installation_inactive",
        "installationOnline" => "installation_offline",
        "binaryDetected" => "binary_not_detected",
        "adapterSupportsVersion" => "version_unsupported",
        "isolatingRuntime" => "runtime_unqualified",
        "brokerModelEffects" | "brokerToolEffects" => "broker_unqualified",
        "credentialCutoff" => "cutoff_unproven",
        "replacementDrain" => "drain_unproven",
        _ => "prerequisites_unmet",
    }
}

/// The recorded refusal: the first unmet check's code, and a bounded reason.
pub(super) fn refusal(checks: &[Value]) -> (&'static str, String) {
    let unmet: Vec<&Value> = checks.iter().filter(|c| c["met"] != true).collect();
    let Some(first) = unmet.first() else {
        return ("live_execution_disabled", LIVE_DISABLED.to_owned());
    };
    let reason = format!(
        "{} of {} prerequisites unmet. {}",
        unmet.len(),
        checks.len(),
        first["detail"].as_str().unwrap_or_default()
    );
    let reason: String = reason.chars().take(500).collect();
    (
        refusal_code(first["check"].as_str().unwrap_or_default()),
        reason,
    )
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((pool, installation)): Path<(String, String)>,
    req: Request,
) -> Response {
    record(&app, &id, &pool, &installation, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn record(
    app: &App,
    id: &RequestId,
    pool: &str,
    installation: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let pool = uuid_param("poolId", pool)?;
    let installation = uuid_param("installationId", installation)?;
    let obj = input::object(&req)?;
    let body = validate(obj).map_err(input::invalid)?;
    let path = req.uri().path().to_owned();
    let idem = crate::idempotency::PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        &path,
        &Value::Object(obj.clone()),
    )?;
    if let Some((code, replay)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((code, Entity(replay)).into_response());
    }
    let snap = Snapshot::load(&mut ctx.tx, &pool, &installation).await?;
    let current = matches!(snap.inventory(ADAPTER_PROBE), Inventory::Detected { ref version, ref sha }
        if *version == body.version && *sha == body.sha);
    if !current {
        return Err(Problem::PreconditionFailed(
            "The installation no longer detects the Codex CLI binary you reviewed (another version or executable, an expired report, or the installation is offline or revoked). Reload and review it again; nothing was recorded.",
            None,
        ));
    }
    let report = snap.latest_report().ok_or(Problem::Internal)?.to_owned();
    let checks = snap.checks(ADAPTER_PROBE);
    let (code, reason) = refusal(&checks);
    let row = sqlx::query(concat!(
        "INSERT INTO harness_certification_attempts
           (tenant_id, company_id, pool_id, installation_id, probe, binary_version,
            executable_sha256, detection_report_id, adapter, adapter_version, protocol_version,
            transport, mode, outcome, code, reason, checks, usage_disposition, requested_by,
            request_id)
         VALUES (auth.current_tenant_id(), $1::text::uuid, $2::text::uuid, $3::text::uuid, $4, $5,
                 $6, $7::text::uuid, $8, $9, $10, $11, $12, 'refused', $13, $14, $15::text::jsonb,
                 'none', $16::text::uuid, $17::text::uuid)
         RETURNING ",
        attempt_columns!()
    ))
    .bind(&snap.company)
    .bind(&pool)
    .bind(&installation)
    .bind(ADAPTER_PROBE)
    .bind(&body.version)
    .bind(&body.sha)
    .bind(&report)
    .bind(ADAPTER)
    .bind(super::ADAPTER_VERSION)
    .bind(PROTOCOL_VERSION)
    .bind(TRANSPORT)
    .bind(&body.mode)
    .bind(code)
    .bind(&reason)
    .bind(Value::Array(checks).to_string())
    .bind(&ctx.user)
    .bind(&id.0)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let attempt = attempt_json(&row)?;
    let attempt_id = attempt["id"].as_str().unwrap_or_default().to_owned();
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &attempt_id,
        kind: "harness_certification_attempt",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "harness.certification.attempt",
        "HarnessCertificationRefused",
        json!({"installationId":installation,"probe":ADAPTER_PROBE,"mode":body.mode,
            "binaryVersion":body.version,"executableSha256":body.sha,"code":code,
            "adapterVersion":ADAPTER_VERSION}),
        json!({"attemptId":attempt_id,"poolId":pool,"installationId":installation,
            "outcome":"refused","code":code}),
    )
    .await?;
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &attempt)
        .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(attempt)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_refusal_names_the_first_unmet_check() {
        let checks = super::super::checks(true, true, true, Some(("0.172.0", "s", "r")));
        let (code, reason) = refusal(&checks);
        assert_eq!(code, "runtime_unqualified");
        assert!(reason.starts_with("5 of 9 prerequisites unmet."));
        assert!(reason.len() <= 500);
        let offline = super::super::checks(true, true, false, Some(("0.172.0", "s", "r")));
        assert_eq!(refusal(&offline).0, "installation_offline");
        let all: Vec<Value> = checks
            .iter()
            .map(|c| {
                let mut c = c.clone();
                c["met"] = json!(true);
                c
            })
            .collect();
        // Even with every check met, this build executes nothing.
        assert_eq!(refusal(&all).0, "live_execution_disabled");
    }

    #[test]
    fn the_body_is_strict() {
        let ok = json!({"probe":"codex","mode":"readOnly","binaryVersion":"0.172.0",
            "executableSha256": format!("sha256:{}", "a".repeat(64))});
        assert!(validate(ok.as_object().unwrap()).is_ok());
        for bad in [
            json!({"probe":"claude_code","mode":"readOnly","binaryVersion":"0.1.0",
                "executableSha256": format!("sha256:{}", "a".repeat(64))}),
            json!({"probe":"codex","mode":"fullAuto","binaryVersion":"0.1.0",
                "executableSha256": format!("sha256:{}", "a".repeat(64))}),
            json!({"probe":"codex","mode":"readOnly","binaryVersion":"0.1.0",
                "executableSha256": "sha256:XYZ"}),
            json!({"probe":"codex","mode":"readOnly","binaryVersion":"0.1.0",
                "executableSha256": format!("sha256:{}", "a".repeat(64)),"certified":true}),
        ] {
            assert!(validate(bad.as_object().unwrap()).is_err(), "{bad}");
        }
    }
}
