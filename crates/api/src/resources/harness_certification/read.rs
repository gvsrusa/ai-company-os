//! `GET /v1/worker-pools/{pool_id}/installations/{installation_id}/harness-certification`: each
//! catalog backend's tuple state on one installation, its prerequisite checks, its certified
//! tuples and the installation's attempts, for owners and admins (`policy.manage`; RLS admits
//! only them). Everything is derived on this read from the current installation, pool,
//! inventory, certifications and revocations.
use super::{
    ADAPTER, ADAPTER_PROBE, ADAPTER_VERSION, Inventory, LIVE_DISABLED, MODES, PROTOCOL_VERSION,
    Snapshot, TRANSPORT, TupleFacts, attempt_columns, attempt_json, state,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{Tx, cli_inventory::CATALOG, scope, uuid_param},
};
use axum::{
    extract::{Extension, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

const TUPLES: &str = r#"SELECT t.id::text AS id, t.probe, t.binary_version, t.executable_sha256,
    t.adapter, t.adapter_version, t.protocol_version, t.transport, t.mode, t.runtime,
    t.mcp_config_digest, t.attempt_id::text AS attempt,
    to_char(t.certified_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS certified,
    r.reason, r.revoked_by::text AS revoked_by,
    to_char(r.revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS revoked
    FROM harness_certified_tuples t
    LEFT JOIN harness_tuple_revocations r ON r.tenant_id=t.tenant_id AND r.tuple_id=t.id
    WHERE t.pool_id=$1::text::uuid AND t.installation_id=$2::text::uuid
    ORDER BY t.certified_at DESC, t.id DESC LIMIT 50"#;

pub(super) fn tuple_json(r: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    let revoked: Option<&str> = r.try_get("revoked")?;
    Ok(json!({
        "id": r.try_get::<&str, _>("id")?,
        "probe": r.try_get::<&str, _>("probe")?,
        "binaryVersion": r.try_get::<&str, _>("binary_version")?,
        "executableSha256": r.try_get::<&str, _>("executable_sha256")?,
        "adapter": r.try_get::<&str, _>("adapter")?,
        "adapterVersion": r.try_get::<&str, _>("adapter_version")?,
        "protocolVersion": r.try_get::<&str, _>("protocol_version")?,
        "transport": r.try_get::<&str, _>("transport")?,
        "mode": r.try_get::<&str, _>("mode")?,
        "runtime": r.try_get::<&str, _>("runtime")?,
        "mcpConfigDigest": r.try_get::<&str, _>("mcp_config_digest")?,
        "attemptId": r.try_get::<&str, _>("attempt")?,
        "certifiedAt": r.try_get::<&str, _>("certified")?,
        "revocation": match revoked {
            Some(at) => json!({
                "reason": r.try_get::<&str, _>("reason")?,
                "revokedBy": r.try_get::<&str, _>("revoked_by")?,
                "revokedAt": at,
            }),
            None => Value::Null,
        },
    }))
}

/// The whole certification view of one installation (also the attempt's precondition basis).
pub(super) async fn view(
    tx: &mut Tx,
    pool: &str,
    installation: &str,
) -> Result<(Snapshot, Value), Problem> {
    let snap = Snapshot::load(tx, pool, installation).await?;
    let tuples = sqlx::query(TUPLES)
        .bind(pool)
        .bind(installation)
        .fetch_all(&mut **tx)
        .await?;
    let attempts = sqlx::query(concat!(
        "SELECT ",
        attempt_columns!(),
        " FROM harness_certification_attempts
          WHERE pool_id=$1::text::uuid AND installation_id=$2::text::uuid
          ORDER BY created_at DESC, id DESC LIMIT 10"
    ))
    .bind(pool)
    .bind(installation)
    .fetch_all(&mut **tx)
    .await?
    .iter()
    .map(attempt_json)
    .collect::<Result<Vec<_>, _>>()?;
    let mut backends = Vec::new();
    for (probe, name) in CATALOG {
        let has_adapter = probe == ADAPTER_PROBE;
        let mine: Vec<&sqlx::postgres::PgRow> = tuples
            .iter()
            .filter(|t| t.try_get::<&str, _>("probe").is_ok_and(|p| p == probe))
            .collect();
        let facts = mine
            .iter()
            .map(|t| {
                Ok(TupleFacts {
                    version: t.try_get("binary_version")?,
                    sha: t.try_get("executable_sha256")?,
                    revoked: t.try_get::<Option<&str>, _>("revoked")?.is_some(),
                })
            })
            .collect::<Result<Vec<_>, Problem>>()?;
        let inventory = snap.inventory(probe);
        let checks = if has_adapter {
            snap.checks(probe)
        } else {
            Vec::new()
        };
        let st = state(has_adapter, &inventory, &facts, &checks);
        let certified_modes: Vec<Value> = match &inventory {
            Inventory::Detected { version, sha } => mine
                .iter()
                .filter(|t| {
                    t.try_get::<&str, _>("binary_version")
                        .is_ok_and(|v| v == version)
                        && t.try_get::<&str, _>("executable_sha256")
                            .is_ok_and(|s| s == sha)
                        && t.try_get::<Option<&str>, _>("revoked")
                            .is_ok_and(|r| r.is_none())
                })
                .filter_map(|t| t.try_get::<&str, _>("mode").ok())
                .map(|m| json!(m))
                .collect(),
            _ => Vec::new(),
        };
        let mut certified_modes = certified_modes;
        certified_modes.dedup();
        backends.push(json!({
            "probe": probe,
            "name": name,
            "state": st,
            "adapter": if has_adapter {
                json!({"id":ADAPTER,"probe":ADAPTER_PROBE,"adapterVersion":ADAPTER_VERSION,
                    "protocolVersion":PROTOCOL_VERSION,"transport":TRANSPORT,"modes":MODES})
            } else {
                Value::Null
            },
            "certifiedModes": certified_modes,
            "detection": snap.detection(probe),
            "checks": checks,
            "canAttempt": has_adapter && matches!(inventory, Inventory::Detected { .. }),
            "certifications": mine.iter().take(5).map(|t| tuple_json(t))
                .collect::<Result<Vec<_>, _>>()?,
            "attempts": if has_adapter { attempts.clone() } else { Vec::new() },
        }));
    }
    let body = json!({
        "poolId": pool,
        "installationId": installation,
        "checkedAt": snap.checked,
        "liveExecution": {"enabled": false, "reason": LIVE_DISABLED},
        "backends": backends,
    });
    Ok((snap, body))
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
        let (_, body) = view(&mut ctx.tx, &pool, &installation).await?;
        ctx.tx.commit().await?;
        Ok(Entity(body).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
