//! `POST …/gateways/{peer_id}/tests` (owner/admin, optional `Idempotency-Key`): one bounded mode
//! test of the route's pinned peer, against the revision and generation the person reviewed (412
//! when another is current, 409 when revoked). While live remote use is not qualified the test is
//! decided on its checks and recorded as `refused`: nothing is sent to the gateway, dispatched or
//! charged. The receipt pins the revision, generation, installation generation and peer tuple.
use super::{Connection, Installation, challenge::REVOKED, checks, read, refs_drift, refusal};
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
use serde_json::{Value, json};
use sqlx::Row;

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((pool, installation, peer)): Path<(String, String, String)>,
    req: Request,
) -> Response {
    inner(&app, &id, &pool, &installation, &peer, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn inner(
    app: &App,
    id: &RequestId,
    pool: &str,
    installation: &str,
    peer: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let pool = uuid_param("poolId", pool)?;
    let installation = uuid_param("installationId", installation)?;
    let peer = uuid_param("peerId", peer)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    input::check_keys(
        obj,
        &["mode", "autonomy", "revision", "generation"],
        &mut errors,
    );
    let mode = obj
        .get("mode")
        .and_then(Value::as_str)
        .filter(|m| {
            (1..=64).contains(&m.len())
                && m.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
        })
        .map(str::to_owned);
    if mode.is_none() {
        errors.push(issue("mode", "must be a mode ID"));
    }
    let autonomy = obj
        .get("autonomy")
        .and_then(Value::as_str)
        .filter(|a| ["supervised", "fullAuto"].contains(a))
        .map(str::to_owned);
    if autonomy.is_none() {
        errors.push(issue(
            "autonomy",
            "Invalid option: expected one of \"supervised\"|\"fullAuto\"",
        ));
    }
    let revision = input::positive_integer(obj.get("revision"), "revision", &mut errors);
    let generation = input::positive_integer(obj.get("generation"), "generation", &mut errors);
    let (Some(mode), Some(autonomy), Some(revision), Some(generation)) =
        (mode, autonomy, revision, generation)
    else {
        return Err(input::invalid(errors));
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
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
    let inst = Installation::load(&mut ctx.tx, &pool, &installation).await?;
    // Hold the route against a concurrent claim, disconnect or revocation.
    read::route_of(&mut ctx.tx, &pool, &installation, &peer, true).await?;
    let g = sqlx::query(
        "SELECT company_id::text AS company, status, revision, generation FROM gateway_peers
          WHERE id=$1::text::uuid",
    )
    .bind(&peer)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let status: String = g.try_get("status")?;
    let current_rev: i32 = g.try_get("revision")?;
    let current_gen: i32 = g.try_get("generation")?;
    if status == "revoked" {
        return Err(Problem::CodedConflict(
            "gateway_route_revoked",
            REVOKED.into(),
            None,
        ));
    }
    if i64::from(current_rev) != revision || i64::from(current_gen) != generation {
        return Err(Problem::PreconditionFailed(
            "The route was paired again, disconnected or revoked since you reviewed it. Reload and review the current peer; nothing was recorded.",
            Some(current_rev),
        ));
    }
    if status != "paired" {
        return Err(Problem::CodedConflict(
            "gateway_route_unpaired",
            "This route has no paired peer at its current generation; pair it before testing a mode. Nothing was recorded.".into(),
            None,
        ));
    }
    let claim = sqlx::query(
        "SELECT peer_identity, protocol, build, transport, modes::text AS modes,
                credential_refs::text AS refs
           FROM gateway_claims WHERE peer_id=$1::text::uuid AND revision=$2",
    )
    .bind(&peer)
    .bind(current_rev)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let modes: Value =
        serde_json::from_str(claim.try_get::<&str, _>("modes")?).unwrap_or(json!([]));
    if !modes
        .as_array()
        .into_iter()
        .flatten()
        .any(|m| m["id"] == mode.as_str())
    {
        return Err(input::invalid(vec![issue(
            "mode",
            "is not a mode the pinned peer advertised",
        )]));
    }
    let refs: Value = serde_json::from_str(claim.try_get::<&str, _>("refs")?).unwrap_or(json!([]));
    let fence: Option<String> =
        sqlx::query_scalar("SELECT public.gateway_route_fence($1::text::uuid, $2, $3, $4)")
            .bind(&peer)
            .bind(current_rev)
            .bind(current_gen)
            .bind(inst.generation)
            .fetch_one(&mut *ctx.tx)
            .await?;
    if let Some(reason) = fence.as_deref() {
        return Err(Problem::CodedConflict(
            "gateway_route_fenced",
            format!(
                "This route is fenced ({reason}); nothing was recorded. Pair it again to test a mode."
            ),
            None,
        ));
    }
    let outcome: Option<String> = sqlx::query_scalar(
        "SELECT outcome FROM gateway_connection_reports
          WHERE peer_id=$1::text::uuid AND revision=$2 AND generation=$3 AND outcome<>'fenced'
          ORDER BY received_at DESC, id DESC LIMIT 1",
    )
    .bind(&peer)
    .bind(current_rev)
    .bind(current_gen)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let drift = refs_drift(&mut ctx.tx, &refs).await?;
    let checks = checks(
        inst.active,
        inst.online,
        None,
        Connection::of(outcome.as_deref()),
        drift.as_deref(),
    );
    let (code, reason) = refusal(&checks);
    let row = sqlx::query(
        r#"INSERT INTO gateway_mode_tests (tenant_id, company_id, pool_id, installation_id, peer_id,
              revision, generation, installation_generation, peer_identity, protocol, build,
              transport, mode, autonomy, outcome, code, reason, checks, requested_by, request_id)
           VALUES (auth.current_tenant_id(), $1::text::uuid, $2::text::uuid, $3::text::uuid,
              $4::text::uuid, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'refused', $14, $15,
              $16::text::jsonb, $17::text::uuid, $18::text::uuid)
           RETURNING id::text AS id, revision, generation, installation_generation, mode, autonomy,
              outcome, code, reason, checks::text AS checks, requested_by::text AS requested_by,
              to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS requested"#,
    )
    .bind(g.try_get::<&str, _>("company")?)
    .bind(&pool)
    .bind(&installation)
    .bind(&peer)
    .bind(current_rev)
    .bind(current_gen)
    .bind(inst.generation)
    .bind(claim.try_get::<&str, _>("peer_identity")?)
    .bind(claim.try_get::<Option<&str>, _>("protocol")?)
    .bind(claim.try_get::<Option<&str>, _>("build")?)
    .bind(claim.try_get::<&str, _>("transport")?)
    .bind(&mode)
    .bind(&autonomy)
    .bind(code)
    .bind(&reason)
    .bind(Value::Array(checks).to_string())
    .bind(&ctx.user)
    .bind(&id.0)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let body = read::test_json(&row)?;
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &peer,
        kind: "gateway_route",
        version: current_gen,
    }
    .record(
        &mut ctx.tx,
        "gateway.mode_test.create",
        "GatewayModeTestRecorded",
        json!({"mode": mode, "autonomy": autonomy, "outcome": "refused", "code": code}),
        json!({"peerId": peer, "testId": body["id"], "revision": current_rev,
            "generation": current_gen}),
    )
    .await?;
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &body)
        .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}
