//! `POST …/gateways/{peer_id}/revocation` (owner/admin): disconnects (`kind: disconnect`) or
//! revokes (`kind: revoke`, terminal) a route against the generation the person reviewed. Either
//! advances the route's generation by one and cancels its open challenge in the same
//! transaction, so a queued claim, a reconnect or any effect pinned to the old generation is
//! fenced, and restarting the installation cannot restore it. A disconnected route is paired
//! again only from a fresh challenge. A repeated revocation returns the original receipt. Claims,
//! tests and reconnect reports stay as evidence.
use super::{challenge::REVOKED, read};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{change, input, scope, uuid_param},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

pub(super) async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((pool, installation, peer)): Path<(String, String, String)>,
    req: Request,
) -> Response {
    inner(&app, &id, &pool, &installation, &peer, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

macro_rules! receipt_sql {
    ($cond:literal) => {
        concat!(
            "SELECT kind, revision, generation, reason, revoked_by::text AS revoked_by, ",
            read::ts!("revoked_at"),
            " AS revoked FROM gateway_revocations WHERE peer_id=$1::text::uuid AND ",
            $cond
        )
    };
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
    input::check_keys(obj, &["kind", "reason", "expectedGeneration"], &mut errors);
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .filter(|k| ["disconnect", "revoke"].contains(k))
        .map(str::to_owned);
    if kind.is_none() {
        errors.push(issue(
            "kind",
            "Invalid option: expected one of \"disconnect\"|\"revoke\"",
        ));
    }
    let reason = input::text(obj.get("reason"), "reason", 1, 500, &mut errors).map(str::to_owned);
    if reason
        .as_deref()
        .is_some_and(|r| r.chars().any(char::is_control))
    {
        errors.push(issue("reason", "no control characters"));
    }
    let expected = input::positive_integer(
        obj.get("expectedGeneration"),
        "expectedGeneration",
        &mut errors,
    );
    let (Some(kind), Some(reason), Some(expected)) = (kind, reason, expected) else {
        return Err(input::invalid(errors));
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    // The route row serializes this against a claim (the installation takes it first too).
    read::route_of(&mut ctx.tx, &pool, &installation, &peer, true).await?;
    let g = sqlx::query(
        "SELECT company_id::text AS company, status, revision, generation FROM gateway_peers
          WHERE id=$1::text::uuid",
    )
    .bind(&peer)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let company: String = g.try_get("company")?;
    let status: String = g.try_get("status")?;
    let revision: i32 = g.try_get("revision")?;
    let generation: i32 = g.try_get("generation")?;
    if status == "revoked" {
        if kind == "revoke" {
            let r = sqlx::query(receipt_sql!("kind='revoke'"))
                .bind(&peer)
                .fetch_one(&mut *ctx.tx)
                .await?;
            let body = receipt(&peer, &r, "alreadyRevoked")?;
            ctx.tx.commit().await?;
            return Ok(Entity(body).into_response());
        }
        return Err(Problem::CodedConflict(
            "gateway_route_revoked",
            REVOKED.into(),
            None,
        ));
    }
    if i64::from(generation) != expected {
        return Err(Problem::PreconditionFailed(
            "The route changed since you reviewed it (it was disconnected or paired again). Reload and review it; nothing changed.",
            Some(generation),
        ));
    }
    if kind == "disconnect" && status == "disconnected" {
        return Err(Problem::CodedConflict(
            "gateway_route_disconnected",
            "This route is already disconnected; pair it again or revoke it. Nothing changed."
                .into(),
            None,
        ));
    }
    let next = generation + 1;
    let new_status = if kind == "revoke" {
        "revoked"
    } else {
        "disconnected"
    };
    sqlx::query(
        "UPDATE gateway_peers SET status=$2, generation=$3, updated_at=now() WHERE id=$1::text::uuid",
    )
    .bind(&peer)
    .bind(new_status)
    .bind(next)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "INSERT INTO gateway_revocations (tenant_id, company_id, peer_id, kind, revision, generation,
            reason, revoked_by, request_id)
         VALUES (auth.current_tenant_id(), $1::text::uuid, $2::text::uuid, $3, $4, $5, $6,
            $7::text::uuid, $8::text::uuid)",
    )
    .bind(&company)
    .bind(&peer)
    .bind(&kind)
    .bind(revision)
    .bind(next)
    .bind(&reason)
    .bind(&ctx.user)
    .bind(&id.0)
    .execute(&mut *ctx.tx)
    .await?;
    let r = sqlx::query(receipt_sql!("generation=$2"))
        .bind(&peer)
        .bind(next)
        .fetch_one(&mut *ctx.tx)
        .await?;
    let body = receipt(&peer, &r, "recorded")?;
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &peer,
        kind: "gateway_route",
        version: next,
    }
    .record(
        &mut ctx.tx,
        if kind == "revoke" {
            "gateway.route.revoke"
        } else {
            "gateway.route.disconnect"
        },
        if kind == "revoke" {
            "GatewayRouteRevoked"
        } else {
            "GatewayRouteDisconnected"
        },
        json!({"kind": kind, "expectedGeneration": expected}),
        json!({"peerId": peer, "companyId": company, "revision": revision, "generation": next}),
    )
    .await?;
    ctx.tx.commit().await?;
    Ok(Entity(body).into_response())
}

fn receipt(peer: &str, r: &sqlx::postgres::PgRow, outcome: &str) -> Result<Value, Problem> {
    Ok(json!({
        "peerId": peer,
        "kind": r.try_get::<&str, _>("kind")?,
        "revision": r.try_get::<i32, _>("revision")?,
        "generation": r.try_get::<i32, _>("generation")?,
        "reason": r.try_get::<&str, _>("reason")?,
        "revokedBy": r.try_get::<&str, _>("revoked_by")?,
        "revokedAt": r.try_get::<&str, _>("revoked")?,
        "outcome": outcome,
    }))
}
