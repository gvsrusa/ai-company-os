//! `POST …/installations/{installation_id}/gateways` (owner/admin, `policy.manage`): approves a
//! normalized `wss://` endpoint for the installation and issues a five-minute, single-use pairing
//! challenge for its route (a new route, or the existing unrevoked route of that endpoint for a
//! fresh pairing). The answer carries the pairing text (with the nonce) exactly once; only the
//! nonce's digest is stored. A new challenge supersedes the route's open one. Nothing connects
//! from here: the installation connects outbound and claims the challenge itself.
use super::{Installation, challenge_digest, normalize_endpoint, pairing_text, read, sha256_text};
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
use base64::Engine;
use ring::rand::SecureRandom;
use serde_json::{Value, json};
use sqlx::Row;

pub(super) const REVOKED: &str =
    "This gateway route is revoked; nothing changed. Pair the endpoint again as a new route.";

fn valid_secret_name(s: &str) -> bool {
    (3..=64).contains(&s.len())
        && s.as_bytes()[0].is_ascii_uppercase()
        && s.bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((pool, installation)): Path<(String, String)>,
    req: Request,
) -> Response {
    create_inner(&app, &id, &pool, &installation, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn create_inner(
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
    let mut errors = Vec::new();
    input::check_keys(obj, &["endpoint", "label", "credentialSecret"], &mut errors);
    let endpoint = match obj.get("endpoint").and_then(Value::as_str) {
        Some(s) => match normalize_endpoint(s) {
            Ok(e) => Some(e),
            Err(why) => {
                errors.push(issue("endpoint", why));
                None
            }
        },
        None => {
            errors.push(issue("endpoint", "Invalid input: expected string"));
            None
        }
    };
    let label = input::text(obj.get("label"), "label", 1, 80, &mut errors).map(str::to_owned);
    if label
        .as_deref()
        .is_some_and(|l| l.chars().any(char::is_control))
    {
        errors.push(issue("label", "no control characters"));
    }
    let secret = match obj.get("credentialSecret") {
        Some(Value::Null) | None => None,
        Some(Value::String(s)) if valid_secret_name(s) => Some(s.clone()),
        _ => {
            errors.push(issue("credentialSecret", "must be a secret name or null"));
            None
        }
    };
    let (Some(endpoint), Some(label)) = (endpoint, label) else {
        return Err(input::invalid(errors));
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let inst = Installation::load(&mut ctx.tx, &pool, &installation).await?;
    if !inst.active {
        return Err(Problem::CodedConflict(
            "gateway_installation_inactive",
            "This installation or its pool is revoked; no gateway can be paired on it.".into(),
            None,
        ));
    }
    // The credential reference is pinned to the company's active secret at its current version.
    let refs = match &secret {
        None => json!([]),
        Some(name) => {
            let row = sqlx::query(
                "SELECT id::text AS id, version FROM tenant_secrets
                  WHERE company_id=$1::text::uuid AND name=$2 AND status='active'",
            )
            .bind(&inst.company)
            .bind(name)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or_else(|| {
                input::invalid(vec![issue(
                    "credentialSecret",
                    "no active secret of this name in the installation's company",
                )])
            })?;
            json!([{"secretId": row.try_get::<&str, _>("id")?, "secretName": name,
                "version": row.try_get::<i32, _>("version")?}])
        }
    };
    // The route of this endpoint (created on first approval), held before its challenges so a
    // claim or revocation (which take the route first too) is serialized against this one.
    let existing: Option<(String, String, i32)> = sqlx::query_as(
        "SELECT id::text, status, generation FROM gateway_peers
          WHERE pool_id=$1::text::uuid AND installation_id=$2::text::uuid AND endpoint=$3
            AND status<>'revoked' FOR UPDATE",
    )
    .bind(&pool)
    .bind(&installation)
    .bind(&endpoint)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let (peer, generation, created) = match existing {
        Some((peer, _, generation)) => (peer, generation, false),
        None => {
            let peer: String = sqlx::query_scalar(
                "INSERT INTO gateway_peers (tenant_id, company_id, pool_id, installation_id, endpoint,
                    label, created_by)
                 VALUES (auth.current_tenant_id(), $1::text::uuid, $2::text::uuid, $3::text::uuid,
                    $4, $5, $6::text::uuid)
                 RETURNING id::text",
            )
            .bind(&inst.company)
            .bind(&pool)
            .bind(&installation)
            .bind(&endpoint)
            .bind(&label)
            .bind(&ctx.user)
            .fetch_one(&mut *ctx.tx)
            .await?;
            (peer, 1, true)
        }
    };
    sqlx::query(
        "UPDATE gateway_challenges SET state='superseded', closed_at=now()
          WHERE peer_id=$1::text::uuid AND state='open'",
    )
    .bind(&peer)
    .execute(&mut *ctx.tx)
    .await?;
    let mut raw = [0u8; 32];
    ring::rand::SystemRandom::new()
        .fill(&mut raw)
        .map_err(|_| Problem::Internal)?;
    let nonce = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw);
    let nonce_sha = sha256_text(nonce.as_bytes());
    let challenge = uuid::Uuid::new_v4().to_string();
    let expires: String = sqlx::query_scalar(
        r#"SELECT to_char((now()+interval '5 minutes') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')"#,
    )
    .fetch_one(&mut *ctx.tx)
    .await?;
    let digest = challenge_digest(
        &challenge,
        &installation,
        inst.generation,
        &peer,
        &endpoint,
        generation,
        &nonce_sha,
        &expires,
        &refs,
    );
    sqlx::query(
        "INSERT INTO gateway_challenges (id, tenant_id, company_id, pool_id, installation_id, peer_id,
            endpoint, nonce_sha256, challenge_digest, installation_generation, generation,
            credential_refs, expires_at, created_by, request_id)
         VALUES ($1::text::uuid, auth.current_tenant_id(), $2::text::uuid, $3::text::uuid,
            $4::text::uuid, $5::text::uuid, $6, $7, $8, $9, $10, $11::text::jsonb,
            $12::text::timestamptz, $13::text::uuid, $14::text::uuid)",
    )
    .bind(&challenge)
    .bind(&inst.company)
    .bind(&pool)
    .bind(&installation)
    .bind(&peer)
    .bind(&endpoint)
    .bind(&nonce_sha)
    .bind(&digest)
    .bind(inst.generation)
    .bind(generation)
    .bind(refs.to_string())
    .bind(&expires)
    .bind(&ctx.user)
    .bind(&id.0)
    .execute(&mut *ctx.tx)
    .await?;
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &peer,
        kind: "gateway_route",
        version: generation,
    }
    .record(
        &mut ctx.tx,
        "gateway.challenge.create",
        "GatewayPairingChallenged",
        json!({"installationId": installation, "endpoint": endpoint, "challengeDigest": digest,
            "routeCreated": created}),
        json!({"peerId": peer, "challengeId": challenge, "installationId": installation,
            "generation": generation}),
    )
    .await?;
    let route = read::one(&mut ctx.tx, &peer, &inst).await?;
    ctx.tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        Entity(json!({
            "peerId": peer,
            "challengeId": challenge,
            "endpoint": endpoint,
            "pairingText": pairing_text(&installation, &challenge, &endpoint, &nonce),
            "challengeDigest": digest,
            "installationGeneration": inst.generation,
            "generation": generation,
            "expiresAt": expires,
            "route": route,
        })),
    )
        .into_response())
}
