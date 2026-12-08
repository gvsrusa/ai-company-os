//! `GET …/installations/{installation_id}/gateways` and `GET …/gateways/{peer_id}` (owner/admin):
//! each route's state now, pinned peer tuple, open challenge (never its nonce), latest reconnect,
//! modes and capability observations, the checks a mode test is decided on, the latest tests and
//! the disconnect/revocation receipts.
use super::{Connection, Installation, LIVE_DISABLED, TRANSPORT, checks, refs_drift, state};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{Tx, scope, uuid_param},
};
use axum::{
    extract::{Extension, Path, Request, State},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

/// `to_char(<col>)` as an ISO 8601 UTC literal, kept a literal so queries stay static SQL.
macro_rules! ts {
    ($col:literal) => {
        concat!(
            "to_char(",
            $col,
            r#" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#
        )
    };
}
pub(super) use ts;

/// One route as an operator sees it now (`GatewayPeer`).
pub(super) async fn one(tx: &mut Tx, peer: &str, inst: &Installation) -> Result<Value, Problem> {
    let g = sqlx::query(concat!(
        "SELECT id::text AS id, pool_id::text AS pool, installation_id::text AS installation,
                endpoint, label, status, revision, generation, created_by::text AS created_by,
                ",
        ts!("created_at"),
        " AS created, ",
        ts!("updated_at"),
        " AS updated
           FROM gateway_peers WHERE id=$1::text::uuid"
    ))
    .bind(peer)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    let status: String = g.try_get("status")?;
    let revision: i32 = g.try_get("revision")?;
    let generation: i32 = g.try_get("generation")?;
    let pinned = sqlx::query(concat!(
        "SELECT revision, peer_identity, identity_kind, transport, protocol, build, modes::text AS modes,
                capabilities::text AS caps, credential_refs::text AS refs, challenge_digest,
                installation_generation, generation, endpoint, ",
        ts!("observed_at"),
        " AS observed, ",
        ts!("claimed_at"),
        " AS claimed
           FROM gateway_claims WHERE peer_id=$1::text::uuid AND revision=$2"
    ))
    .bind(peer)
    .bind(revision)
    .fetch_optional(&mut **tx)
    .await?;
    let open = sqlx::query(concat!(
        "SELECT id::text AS id, challenge_digest, installation_generation, generation,
                ",
        ts!("expires_at"),
        " AS expires, ",
        ts!("created_at"),
        " AS created
           FROM gateway_challenges
          WHERE peer_id=$1::text::uuid AND state='open' AND expires_at>now()"
    ))
    .bind(peer)
    .fetch_optional(&mut **tx)
    .await?;
    let conn = sqlx::query(concat!(
        "SELECT outcome, fence_reason, observed_identity, revision, generation,
                ",
        ts!("observed_at"),
        " AS observed, ",
        ts!("received_at"),
        " AS received
           FROM gateway_connection_reports WHERE peer_id=$1::text::uuid
          ORDER BY received_at DESC, id DESC LIMIT 1"
    ))
    .bind(peer)
    .fetch_optional(&mut **tx)
    .await?;
    // The latest non-fenced observation of the current revision and generation decides the state.
    let current_outcome: Option<String> = sqlx::query_scalar(
        "SELECT outcome FROM gateway_connection_reports
          WHERE peer_id=$1::text::uuid AND revision=$2 AND generation=$3 AND outcome<>'fenced'
          ORDER BY received_at DESC, id DESC LIMIT 1",
    )
    .bind(peer)
    .bind(revision)
    .bind(generation)
    .fetch_optional(&mut **tx)
    .await?;
    let connection = Connection::of(current_outcome.as_deref());
    let fence: Option<String> =
        sqlx::query_scalar("SELECT public.gateway_route_fence($1::text::uuid, $2, $3, $4)")
            .bind(peer)
            .bind(revision)
            .bind(generation)
            .bind(inst.generation)
            .fetch_one(&mut **tx)
            .await?;
    let refs: Value = match &pinned {
        Some(p) => serde_json::from_str(p.try_get::<&str, _>("refs")?).unwrap_or(json!([])),
        None => json!([]),
    };
    let drift = refs_drift(tx, &refs).await?;
    let checks = checks(
        inst.active,
        inst.online,
        fence.as_deref(),
        connection,
        drift.as_deref(),
    );
    let modes: Value = match &pinned {
        Some(p) => serde_json::from_str(p.try_get::<&str, _>("modes")?).unwrap_or(json!([])),
        None => json!([]),
    };
    let unmet: Vec<String> = checks
        .iter()
        .filter(|c| c["met"] != true)
        .map(|c| c["detail"].as_str().unwrap_or_default().to_owned())
        .collect();
    let mode_rows: Vec<Value> = modes
        .as_array()
        .into_iter()
        .flatten()
        .map(|m| {
            json!({"mode": m["id"], "name": m["name"], "certified": false, "eligibleNow": false,
                "missing": unmet})
        })
        .collect();
    let tests = sqlx::query(concat!(
        "SELECT id::text AS id, revision, generation, installation_generation, mode, autonomy,
                outcome, code, reason, checks::text AS checks, requested_by::text AS requested_by,
                ",
        ts!("created_at"),
        " AS requested
           FROM gateway_mode_tests WHERE peer_id=$1::text::uuid
          ORDER BY created_at DESC, id DESC LIMIT 10"
    ))
    .bind(peer)
    .fetch_all(&mut **tx)
    .await?
    .iter()
    .map(test_json)
    .collect::<Result<Vec<_>, Problem>>()?;
    let revocations = sqlx::query(concat!(
        "SELECT kind, revision, generation, reason, revoked_by::text AS revoked_by, ",
        ts!("revoked_at"),
        " AS revoked
           FROM gateway_revocations WHERE peer_id=$1::text::uuid ORDER BY revoked_at DESC LIMIT 10"
    ))
    .bind(peer)
    .fetch_all(&mut **tx)
    .await?
    .iter()
    .map(|r| {
        Ok(json!({
            "kind": r.try_get::<&str, _>("kind")?,
            "revision": r.try_get::<i32, _>("revision")?,
            "generation": r.try_get::<i32, _>("generation")?,
            "reason": r.try_get::<&str, _>("reason")?,
            "revokedBy": r.try_get::<&str, _>("revoked_by")?,
            "revokedAt": r.try_get::<&str, _>("revoked")?,
        }))
    })
    .collect::<Result<Vec<_>, Problem>>()?;
    let pinned_json = match &pinned {
        Some(p) => json!({
            "revision": p.try_get::<i32, _>("revision")?,
            "peerIdentity": p.try_get::<&str, _>("peer_identity")?,
            "identityKind": p.try_get::<&str, _>("identity_kind")?,
            "transport": p.try_get::<&str, _>("transport")?,
            "protocol": p.try_get::<Option<&str>, _>("protocol")?,
            "build": p.try_get::<Option<&str>, _>("build")?,
            "endpoint": p.try_get::<&str, _>("endpoint")?,
            "challengeDigest": p.try_get::<&str, _>("challenge_digest")?,
            "installationGeneration": p.try_get::<i32, _>("installation_generation")?,
            "generation": p.try_get::<i32, _>("generation")?,
            "credentialReferences": refs,
            "capabilities": serde_json::from_str::<Value>(p.try_get::<&str, _>("caps")?)
                .unwrap_or(json!([])),
            "observedAt": p.try_get::<&str, _>("observed")?,
            "claimedAt": p.try_get::<&str, _>("claimed")?,
        }),
        None => Value::Null,
    };
    let open_json = match &open {
        Some(o) => json!({
            "challengeId": o.try_get::<&str, _>("id")?,
            "challengeDigest": o.try_get::<&str, _>("challenge_digest")?,
            "installationGeneration": o.try_get::<i32, _>("installation_generation")?,
            "generation": o.try_get::<i32, _>("generation")?,
            "createdAt": o.try_get::<&str, _>("created")?,
            "expiresAt": o.try_get::<&str, _>("expires")?,
        }),
        None => Value::Null,
    };
    let conn_json = match &conn {
        Some(c) => json!({
            "outcome": c.try_get::<&str, _>("outcome")?,
            "fenceReason": c.try_get::<Option<&str>, _>("fence_reason")?,
            "observedIdentity": c.try_get::<Option<&str>, _>("observed_identity")?,
            "revision": c.try_get::<i32, _>("revision")?,
            "generation": c.try_get::<i32, _>("generation")?,
            "observedAt": c.try_get::<&str, _>("observed")?,
            "receivedAt": c.try_get::<&str, _>("received")?,
        }),
        None => Value::Null,
    };
    let can_test = status == "paired" && !mode_rows.is_empty();
    Ok(json!({
        "id": g.try_get::<&str, _>("id")?,
        "poolId": g.try_get::<&str, _>("pool")?,
        "installationId": g.try_get::<&str, _>("installation")?,
        "endpoint": g.try_get::<&str, _>("endpoint")?,
        "label": g.try_get::<&str, _>("label")?,
        "status": status,
        "state": state(&status, inst.active, inst.online, open.is_some(), connection),
        "revision": revision,
        "generation": generation,
        "fence": fence,
        "pinned": pinned_json,
        "openChallenge": open_json,
        "connection": conn_json,
        "modes": mode_rows,
        "checks": checks,
        "canTest": can_test,
        "tests": tests,
        "revocations": revocations,
        "createdBy": g.try_get::<&str, _>("created_by")?,
        "createdAt": g.try_get::<&str, _>("created")?,
        "updatedAt": g.try_get::<&str, _>("updated")?,
    }))
}

pub(super) fn test_json(r: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    Ok(json!({
        "id": r.try_get::<&str, _>("id")?,
        "revision": r.try_get::<i32, _>("revision")?,
        "generation": r.try_get::<i32, _>("generation")?,
        "installationGeneration": r.try_get::<i32, _>("installation_generation")?,
        "mode": r.try_get::<&str, _>("mode")?,
        "autonomy": r.try_get::<&str, _>("autonomy")?,
        "outcome": r.try_get::<&str, _>("outcome")?,
        "code": r.try_get::<&str, _>("code")?,
        "reason": r.try_get::<&str, _>("reason")?,
        "checks": serde_json::from_str::<Value>(r.try_get::<&str, _>("checks")?)
            .unwrap_or(json!([])),
        "requestedBy": r.try_get::<&str, _>("requested_by")?,
        "requestedAt": r.try_get::<&str, _>("requested")?,
    }))
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((pool, installation)): Path<(String, String)>,
    req: Request,
) -> Response {
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "policy.manage").await?;
        let pool = uuid_param("poolId", &pool)?;
        let installation = uuid_param("installationId", &installation)?;
        let inst = Installation::load(&mut ctx.tx, &pool, &installation).await?;
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT id::text FROM gateway_peers
              WHERE pool_id=$1::text::uuid AND installation_id=$2::text::uuid
              ORDER BY created_at DESC, id LIMIT 50",
        )
        .bind(&pool)
        .bind(&installation)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let mut peers = Vec::with_capacity(ids.len());
        for p in &ids {
            peers.push(one(&mut ctx.tx, p, &inst).await?);
        }
        ctx.tx.commit().await?;
        Ok(Entity(json!({
            "poolId": pool,
            "installationId": installation,
            "checkedAt": inst.checked,
            "installationGeneration": inst.generation,
            "installationActive": inst.active,
            "online": inst.online,
            "liveUse": {"enabled": false, "reason": LIVE_DISABLED},
            "transport": TRANSPORT,
            "peers": peers,
        }))
        .into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

/// The route of this pool's installation (404 otherwise), held for the caller's transaction.
pub(super) async fn route_of(
    tx: &mut Tx,
    pool: &str,
    installation: &str,
    peer: &str,
    lock: bool,
) -> Result<(), Problem> {
    let sql = if lock {
        "SELECT 1 FROM gateway_peers WHERE id=$1::text::uuid AND pool_id=$2::text::uuid
            AND installation_id=$3::text::uuid FOR UPDATE"
    } else {
        "SELECT 1 FROM gateway_peers WHERE id=$1::text::uuid AND pool_id=$2::text::uuid
            AND installation_id=$3::text::uuid"
    };
    sqlx::query(sql)
        .bind(peer)
        .bind(pool)
        .bind(installation)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    Ok(())
}

pub(super) async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((pool, installation, peer)): Path<(String, String, String)>,
    req: Request,
) -> Response {
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "policy.manage").await?;
        let pool = uuid_param("poolId", &pool)?;
        let installation = uuid_param("installationId", &installation)?;
        let peer = uuid_param("peerId", &peer)?;
        let inst = Installation::load(&mut ctx.tx, &pool, &installation).await?;
        route_of(&mut ctx.tx, &pool, &installation, &peer, false).await?;
        let body = one(&mut ctx.tx, &peer, &inst).await?;
        ctx.tx.commit().await?;
        Ok(Entity(body).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
