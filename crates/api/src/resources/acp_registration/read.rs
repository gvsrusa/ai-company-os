//! `GET /v1/worker-pools/{pool_id}/installations/{installation_id}/acp-registrations`: each
//! custom ACP registration of one installation with its state, current and repaired invocation,
//! resolution, checks, attempts, certifications and mode matrix, for owners and admins
//! (`policy.manage`; RLS admits only them). Everything is derived on this read.
use super::{
    ADAPTER, ADAPTER_VERSION, Installation, LIVE_DISABLED, PROTOCOL_VERSION, TRANSPORT,
    changes, checks, refs_drift, resolution, state,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{Tx, scope, uuid_param},
};
use axum::{
    extract::{Extension, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

/// The registrations matching `$filter`, with current and previous revision and revocation.
macro_rules! registrations_sql {
    ($filter:literal) => {
        concat!(
            r#"SELECT g.id::text AS id, g.pool_id::text AS pool, g.installation_id::text AS installation,
        g.name, g.revision, g.created_by::text AS created_by,
        to_char(g.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created,
        to_char(g.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated,
        v.executable_path, v.arguments::text AS arguments, v.arguments_digest, v.transport,
        v.adapter, v.adapter_version, v.protocol_version, v.credential_refs::text AS refs,
        v.invocation_digest,
        pv.executable_path AS p_executable_path, pv.arguments::text AS p_arguments,
        pv.arguments_digest AS p_arguments_digest, pv.transport AS p_transport,
        pv.adapter AS p_adapter, pv.adapter_version AS p_adapter_version,
        pv.protocol_version AS p_protocol_version, pv.credential_refs::text AS p_refs,
        pv.invocation_digest AS p_invocation_digest,
        x.revision AS revoked_revision, x.reason AS revoked_reason,
        x.revoked_by::text AS revoked_by,
        to_char(x.revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS revoked_at
        FROM acp_registrations g
        JOIN acp_registration_revisions v
          ON v.tenant_id=g.tenant_id AND v.registration_id=g.id AND v.revision=g.revision
        LEFT JOIN acp_registration_revisions pv
          ON pv.tenant_id=g.tenant_id AND pv.registration_id=g.id AND pv.revision=g.revision-1
        LEFT JOIN acp_registration_revocations x
          ON x.tenant_id=g.tenant_id AND x.registration_id=g.id
        WHERE "#,
            $filter,
            " ORDER BY g.created_at DESC, g.id DESC LIMIT 50"
        )
    };
}

macro_rules! attempt_columns {
    () => {
        r#"id::text AS id, revision, invocation_digest, executable_sha256, resolution_status,
    adapter, adapter_version, protocol_version, transport, outcome, code, reason,
    checks::text AS checks, negotiated_protocol, agent_info::text AS agent_info,
    agent_capabilities::text AS agent_capabilities, auth_methods::text AS auth_methods,
    modes::text AS modes, runtime, exit_receipt::text AS exit_receipt,
    requested_by::text AS requested_by,
    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created"#
    };
}
pub(super) use attempt_columns;

fn json_col(r: &sqlx::postgres::PgRow, c: &str) -> Result<Value, Problem> {
    match r.try_get::<Option<&str>, _>(c)? {
        Some(s) => serde_json::from_str(s).map_err(|_| Problem::Internal),
        None => Ok(Value::Null),
    }
}

/// A stored revision (`AcpReviewedInvocation`), from columns with prefix `p` ("" or "p_").
fn invocation(r: &sqlx::postgres::PgRow, p: &str) -> Result<Option<Value>, Problem> {
    let col = |c: &str| format!("{p}{c}");
    let Some(path) = r.try_get::<Option<&str>, _>(col("executable_path").as_str())? else {
        return Ok(None);
    };
    Ok(Some(json!({
        "executablePath": path,
        "arguments": json_col(r, &col("arguments"))?,
        "argumentsDigest": r.try_get::<&str, _>(col("arguments_digest").as_str())?,
        "transport": r.try_get::<&str, _>(col("transport").as_str())?,
        "adapter": r.try_get::<&str, _>(col("adapter").as_str())?,
        "adapterVersion": r.try_get::<&str, _>(col("adapter_version").as_str())?,
        "protocolVersion": r.try_get::<&str, _>(col("protocol_version").as_str())?,
        "credentialReferences": json_col(r, &col("refs"))?,
        "invocationDigest": r.try_get::<&str, _>(col("invocation_digest").as_str())?,
    })))
}

pub(super) fn attempt_json(r: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    let info = json_col(r, "agent_info")?;
    let handshake = match r.try_get::<Option<i32>, _>("negotiated_protocol")? {
        Some(v) => json!({
            "protocolVersion": v,
            "agentName": info.get("name").cloned().unwrap_or(Value::Null),
            "agentVersion": info.get("version").cloned().unwrap_or(Value::Null),
            "capabilities": json_col(r, "agent_capabilities")?,
            "authMethods": json_col(r, "auth_methods")?,
            "modes": json_col(r, "modes")?,
        }),
        None => Value::Null,
    };
    Ok(json!({
        "id": r.try_get::<&str, _>("id")?,
        "revision": r.try_get::<i32, _>("revision")?,
        "invocationDigest": r.try_get::<&str, _>("invocation_digest")?,
        "executableSha256": r.try_get::<Option<&str>, _>("executable_sha256")?,
        "resolutionStatus": r.try_get::<Option<&str>, _>("resolution_status")?,
        "adapter": r.try_get::<&str, _>("adapter")?,
        "adapterVersion": r.try_get::<&str, _>("adapter_version")?,
        "protocolVersion": r.try_get::<&str, _>("protocol_version")?,
        "transport": r.try_get::<&str, _>("transport")?,
        "outcome": r.try_get::<&str, _>("outcome")?,
        "code": r.try_get::<&str, _>("code")?,
        "reason": r.try_get::<&str, _>("reason")?,
        "checks": json_col(r, "checks")?,
        "handshake": handshake,
        "runtime": r.try_get::<Option<&str>, _>("runtime")?,
        "exit": json_col(r, "exit_receipt")?,
        "requestedBy": r.try_get::<&str, _>("requested_by")?,
        "requestedAt": r.try_get::<&str, _>("created")?,
    }))
}

/// One registration row → `AcpRegistration`, with its derived state.
async fn registration(
    tx: &mut Tx,
    inst: &Installation,
    r: &sqlx::postgres::PgRow,
) -> Result<Value, Problem> {
    let id: String = r.try_get("id")?;
    let revision: i32 = r.try_get("revision")?;
    let current = invocation(r, "")?.ok_or(Problem::Internal)?;
    let previous = invocation(r, "p_")?;
    let revoked_at: Option<&str> = r.try_get("revoked_at")?;
    let (resolved, resolution_body) = resolution(tx, &id, revision).await?;
    let drift = refs_drift(tx, &current["credentialReferences"]).await?;
    let checks = checks(
        inst.pool_active,
        inst.installation_active,
        inst.online,
        &resolved,
        drift.as_deref(),
    );
    let attempts = sqlx::query(concat!(
        "SELECT ",
        attempt_columns!(),
        " FROM acp_handshake_attempts WHERE registration_id=$1::text::uuid
          ORDER BY created_at DESC, id DESC LIMIT 10"
    ))
    .bind(&id)
    .fetch_all(&mut **tx)
    .await?
    .iter()
    .map(attempt_json)
    .collect::<Result<Vec<_>, _>>()?;
    let revoked = revoked_at.is_some() || !inst.pool_active || !inst.installation_active;
    let sha_now = resolved.sha().map(str::to_owned);
    let certs = sqlx::query(
        r#"SELECT id::text AS id, revision, mode, autonomy, executable_sha256, invocation_digest,
            runtime, mcp_config_digest, handshake_attempt_id::text AS attempt,
            to_char(certified_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS certified
           FROM acp_mode_certifications WHERE registration_id=$1::text::uuid
           ORDER BY certified_at DESC, id DESC LIMIT 10"#,
    )
    .bind(&id)
    .fetch_all(&mut **tx)
    .await?;
    let mut certifications = Vec::new();
    for c in &certs {
        let cur = !revoked
            && c.try_get::<i32, _>("revision")? == revision
            && c.try_get::<&str, _>("invocation_digest")? == current["invocationDigest"]
            && sha_now.as_deref() == Some(c.try_get::<&str, _>("executable_sha256")?);
        certifications.push(json!({
            "id": c.try_get::<&str, _>("id")?,
            "revision": c.try_get::<i32, _>("revision")?,
            "mode": c.try_get::<&str, _>("mode")?,
            "autonomy": c.try_get::<&str, _>("autonomy")?,
            "executableSha256": c.try_get::<&str, _>("executable_sha256")?,
            "invocationDigest": c.try_get::<&str, _>("invocation_digest")?,
            "runtime": c.try_get::<&str, _>("runtime")?,
            "mcpConfigDigest": c.try_get::<&str, _>("mcp_config_digest")?,
            "handshakeAttemptId": c.try_get::<&str, _>("attempt")?,
            "certifiedAt": c.try_get::<&str, _>("certified")?,
            "current": cur,
        }));
    }
    let of_current: Vec<&Value> = attempts
        .iter()
        .filter(|a| a["revision"] == revision)
        .collect();
    let latest = of_current
        .first()
        .map(|a| (a["outcome"].as_str().unwrap_or_default(), a["executableSha256"].as_str()));
    let certified_now = certifications.iter().any(|c| c["current"] == true);
    let st = state(revoked, inst.online, &resolved, revision, latest, certified_now);
    // The mode matrix: what the latest successful handshake of this revision advertised.
    let advertised: Vec<Value> = of_current
        .iter()
        .find(|a| a["outcome"] == "handshaken")
        .and_then(|a| a["handshake"]["modes"].as_array().cloned())
        .unwrap_or_default();
    let modes: Vec<Value> = advertised
        .iter()
        .map(|m| {
            let cert = certifications
                .iter()
                .find(|c| c["current"] == true && c["mode"] == m["id"]);
            let mut missing = Vec::new();
            if cert.is_none() {
                missing.push(json!("No bounded task has passed in this mode on the current revision and executable; a handshake alone does not certify a mode."));
            }
            missing.push(json!(LIVE_DISABLED));
            json!({
                "mode": m["id"], "name": m["name"], "advertised": true,
                "certified": cert.is_some(),
                "autonomy": cert.map(|c| c["autonomy"].clone()).unwrap_or(Value::Null),
                "eligibleNow": false,
                "missing": missing,
            })
        })
        .collect();
    let mut full_auto_missing = Vec::new();
    if !certifications
        .iter()
        .any(|c| c["current"] == true && c["autonomy"] == "fullAuto")
    {
        full_auto_missing.push(json!(
            "No full-auto mode is certified on the current revision and executable."
        ));
    }
    full_auto_missing.push(json!(LIVE_DISABLED));
    full_auto_missing.push(json!("Bounded full-auto also needs an eligible unattended mandate with remaining budget, checked at launch."));
    Ok(json!({
        "id": id,
        "poolId": r.try_get::<&str, _>("pool")?,
        "installationId": r.try_get::<&str, _>("installation")?,
        "name": r.try_get::<&str, _>("name")?,
        "state": st,
        "revision": revision,
        "repairChanges": previous.as_ref().map(|p| changes(p, &current)).unwrap_or_default(),
        "current": current,
        "resolution": resolution_body,
        "checks": checks,
        "canHandshake": revoked_at.is_none(),
        "attempts": attempts,
        "certifications": certifications,
        "modes": modes,
        "fullAuto": {"offered": false, "missing": full_auto_missing},
        "revocation": match revoked_at {
            Some(at) => json!({
                "revision": r.try_get::<i32, _>("revoked_revision")?,
                "reason": r.try_get::<&str, _>("revoked_reason")?,
                "revokedBy": r.try_get::<&str, _>("revoked_by")?,
                "revokedAt": at,
            }),
            None => Value::Null,
        },
        "createdBy": r.try_get::<&str, _>("created_by")?,
        "createdAt": r.try_get::<&str, _>("created")?,
        "updatedAt": r.try_get::<&str, _>("updated")?,
    }))
}

/// One registration's view (after create, repair or for a direct read).
pub(super) async fn one(tx: &mut Tx, registration_id: &str) -> Result<Value, Problem> {
    let row = sqlx::query(registrations_sql!("g.id=$1::text::uuid"))
        .bind(registration_id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    let inst = Installation::load(
        tx,
        row.try_get::<&str, _>("pool")?,
        row.try_get::<&str, _>("installation")?,
    )
    .await?;
    registration(tx, &inst, &row).await
}

pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((pool, installation)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "policy.manage").await?;
        let pool = uuid_param("poolId", &pool)?;
        let installation = uuid_param("installationId", &installation)?;
        let inst = Installation::load(&mut ctx.tx, &pool, &installation).await?;
        let rows = sqlx::query(registrations_sql!(
            "g.pool_id=$1::text::uuid AND g.installation_id=$2::text::uuid"
        ))
        .bind(&pool)
        .bind(&installation)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let mut registrations = Vec::new();
        for r in &rows {
            registrations.push(registration(&mut ctx.tx, &inst, r).await?);
        }
        let body = json!({
            "poolId": pool,
            "installationId": installation,
            "checkedAt": inst.checked,
            "liveExecution": {"enabled": false, "reason": LIVE_DISABLED},
            "adapter": {"id": ADAPTER, "adapterVersion": ADAPTER_VERSION,
                "protocolVersion": PROTOCOL_VERSION, "transports": [TRANSPORT]},
            "registrations": registrations,
        });
        ctx.tx.commit().await?;
        Ok(Entity(body).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

