//! The installation's side of gateway pairing, with its own live credential (never the shared pool
//! token). Tenant, company, pool and installation come from the credential
//! (`auth.worker_gateway_*`), never from the body.
//! - `POST …/installations/{id}/gateway-claims`: after its own outbound TLS connection to the
//!   approved endpoint, the installation presents the pairing text's challenge and nonce with what
//!   it observed (endpoint, redirect, peer identity, protocol, build, modes, capabilities). A claim
//!   consumes the challenge once and pins the next route revision.
//! - `GET …/installations/{id}/gateways`: its paired routes with their pinned tuple.
//! - `POST …/installations/{id}/gateway-connections`: one reconnect observation, checked against
//!   the route fence at the pinned revision and generations.
use super::{TRANSPORT, sha256_text};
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

const MISMATCH: &str = "This credential is not this installation's: an installation claims and reports only its own gateway routes, and the shared pool token none. Nothing was recorded.";

fn sha(s: &str) -> bool {
    s.len() == 71
        && s.starts_with("sha256:")
        && s[7..]
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn observed_at(o: &Map<String, Value>, errors: &mut Vec<Value>) -> Option<String> {
    let v = o
        .get("observedAt")
        .and_then(Value::as_str)
        .filter(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
        .map(str::to_owned);
    if v.is_none() {
        errors.push(issue("observedAt", "must be an ISO 8601 timestamp"));
    }
    v
}

fn count(o: &Map<String, Value>, key: &str, errors: &mut Vec<Value>) -> Option<i32> {
    input::positive_integer(o.get(key), key, errors).and_then(|n| i32::try_from(n).ok())
}

struct Claim {
    challenge: String,
    nonce_sha: String,
    endpoint: String,
    redirected: bool,
    identity: String,
    identity_kind: String,
    protocol: Option<String>,
    build: Option<String>,
    modes: Value,
    capabilities: Value,
    observed: String,
}

fn validate_claim(o: &Map<String, Value>) -> Result<Claim, Vec<Value>> {
    let mut errors = Vec::new();
    input::check_keys(
        o,
        &[
            "challengeId",
            "nonce",
            "endpoint",
            "redirected",
            "peer",
            "modes",
            "capabilities",
            "observedAt",
        ],
        &mut errors,
    );
    let challenge = o
        .get("challengeId")
        .and_then(Value::as_str)
        .and_then(|s| uuid_param("challengeId", s).ok());
    if challenge.is_none() {
        errors.push(issue("challengeId", "must be a UUID"));
    }
    let nonce = o.get("nonce").and_then(Value::as_str).filter(|n| {
        n.len() == 43
            && n.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    });
    if nonce.is_none() {
        errors.push(issue(
            "nonce",
            "must be the pairing text's 43-character nonce",
        ));
    }
    let endpoint = o
        .get("endpoint")
        .and_then(Value::as_str)
        .filter(|e| e.len() <= 512)
        .map(str::to_owned);
    if endpoint.is_none() {
        errors.push(issue(
            "endpoint",
            "must be the endpoint the installation connected to",
        ));
    }
    let redirected = o.get("redirected").and_then(Value::as_bool);
    if redirected.is_none() {
        errors.push(issue("redirected", "Invalid input: expected boolean"));
    }
    let peer = o.get("peer").and_then(Value::as_object);
    let mut identity = None;
    let mut identity_kind = None;
    let mut protocol = None;
    let mut build = None;
    match peer {
        None => errors.push(issue("peer", "Invalid input: expected object")),
        Some(p) => {
            let mut inner = Vec::new();
            input::check_keys(
                p,
                &["identity", "identityKind", "transport", "protocol", "build"],
                &mut inner,
            );
            errors.extend(inner.into_iter().map(|_| issue("peer", "Unrecognized key")));
            identity = p
                .get("identity")
                .and_then(Value::as_str)
                .filter(|s| sha(s))
                .map(str::to_owned);
            if identity.is_none() {
                errors.push(issue("peer.identity", "must be a sha256: digest"));
            }
            identity_kind = p
                .get("identityKind")
                .and_then(Value::as_str)
                .filter(|k| ["tlsCertificate", "tlsPublicKey"].contains(k))
                .map(str::to_owned);
            if identity_kind.is_none() {
                errors.push(issue(
                    "peer.identityKind",
                    "Invalid option: expected one of \"tlsCertificate\"|\"tlsPublicKey\"",
                ));
            }
            if p.get("transport").and_then(Value::as_str) != Some(TRANSPORT) {
                errors.push(issue("peer.transport", "Invalid option: expected \"wss\""));
            }
            for (key, slot) in [("protocol", &mut protocol), ("build", &mut build)] {
                match p.get(key) {
                    Some(Value::Null) => {}
                    Some(Value::String(s))
                        if (1..=100).contains(&s.len()) && !s.chars().any(char::is_control) =>
                    {
                        *slot = Some(s.clone());
                    }
                    _ => errors.push(issue(
                        &format!("peer.{key}"),
                        "must be a short string or null",
                    )),
                }
            }
        }
    }
    let modes = o.get("modes").cloned().filter(Value::is_array);
    if modes.is_none() {
        errors.push(issue("modes", "Invalid input: expected array"));
    }
    let capabilities = o.get("capabilities").cloned().filter(Value::is_array);
    if capabilities.is_none() {
        errors.push(issue("capabilities", "Invalid input: expected array"));
    }
    let observed = observed_at(o, &mut errors);
    match (
        challenge,
        nonce,
        endpoint,
        redirected,
        identity,
        identity_kind,
        modes,
        capabilities,
        observed,
    ) {
        (
            Some(challenge),
            Some(nonce),
            Some(endpoint),
            Some(redirected),
            Some(identity),
            Some(identity_kind),
            Some(modes),
            Some(capabilities),
            Some(observed),
        ) if errors.is_empty() => Ok(Claim {
            challenge,
            nonce_sha: sha256_text(nonce.as_bytes()),
            endpoint,
            redirected,
            identity,
            identity_kind,
            protocol,
            build,
            modes,
            capabilities,
            observed,
        }),
        _ => Err(errors),
    }
}

fn refused(code: &'static str, detail: &str) -> Problem {
    Problem::CodedConflict(code, detail.to_owned(), None)
}

pub(super) async fn claim(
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
        consume(&app.pools.pools, &format!("gateway-claims:{installation}"))?;
        let c = validate_claim(input::object(&req)?).map_err(input::invalid)?;
        let row = sqlx::query(
            "SELECT outcome, peer_id::text AS peer, revision, generation, installation_generation
               FROM auth.worker_gateway_claim($1, $2::text::uuid, $3::text::uuid, $4, $5, $6, $7, $8,
                    'wss', $9, $10, $11::text::jsonb, $12::text::jsonb, $13::text::timestamptz)",
        )
        .bind(&digest)
        .bind(&installation)
        .bind(&c.challenge)
        .bind(&c.nonce_sha)
        .bind(&c.endpoint)
        .bind(c.redirected)
        .bind(&c.identity)
        .bind(&c.identity_kind)
        .bind(c.protocol.as_deref())
        .bind(c.build.as_deref())
        .bind(c.modes.to_string())
        .bind(c.capabilities.to_string())
        .bind(&c.observed)
        .fetch_optional(&app.db)
        .await?
        .ok_or(Problem::PoolUnauthorized)?;
        match row.try_get::<&str, _>("outcome")? {
            "claimed" => Ok(Entity(json!({
                "outcome": "claimed",
                "peerId": row.try_get::<&str, _>("peer")?,
                "revision": row.try_get::<i32, _>("revision")?,
                "generation": row.try_get::<i32, _>("generation")?,
                "installationGeneration": row.try_get::<i32, _>("installation_generation")?,
            }))
            .into_response()),
            "mismatch" => Err(refused("installation_mismatch", MISMATCH)),
            "unknown_challenge" => Err(refused(
                "gateway_challenge_unknown",
                "No open challenge of this installation matches this challenge and nonce. Nothing was recorded.",
            )),
            "replayed" => Err(refused(
                "gateway_challenge_replayed",
                "This challenge was already claimed; a challenge is single-use. Ask an owner or admin for a fresh pairing.",
            )),
            "superseded" | "revoked" => Err(refused(
                "gateway_challenge_closed",
                "This challenge was replaced or cancelled, or the route was disconnected or revoked since it was issued. Nothing was paired.",
            )),
            "expired" => Err(refused(
                "gateway_challenge_expired",
                "This challenge expired (challenges last five minutes). Ask an owner or admin for a fresh pairing.",
            )),
            "generation_stale" => Err(refused(
                "gateway_generation_stale",
                "The installation's generation changed since the challenge was issued. Nothing was paired.",
            )),
            "redirected" | "endpoint_mismatch" => Err(refused(
                "gateway_endpoint_unapproved",
                "The connection was not made to the approved endpoint (it was redirected or went elsewhere). The challenge is cancelled and nothing was paired.",
            )),
            "invalid_time" => Err(input::invalid(vec![issue(
                "observedAt",
                "must not be in the future or more than 10 minutes old",
            )])),
            _ => Err(input::invalid(vec![issue(
                "(body)",
                "The claim is outside the accepted bounds",
            )])),
        }
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

pub(super) async fn routes(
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
        consume(&app.pools.pools, &format!("gateway-routes:{installation}"))?;
        let rows = sqlx::query(
            "SELECT outcome, peer_id::text AS peer, endpoint, revision, generation,
                    installation_generation, peer_identity, identity_kind
               FROM auth.worker_gateway_routes($1, $2::text::uuid)",
        )
        .bind(&digest)
        .bind(&installation)
        .fetch_all(&app.db)
        .await?;
        let Some(first) = rows.first() else {
            return Err(Problem::PoolUnauthorized);
        };
        if first.try_get::<&str, _>("outcome")? == "mismatch" {
            return Err(refused("installation_mismatch", MISMATCH));
        }
        let mut routes = Vec::new();
        for r in &rows {
            if let Some(p) = r.try_get::<Option<&str>, _>("peer")? {
                routes.push(json!({
                    "peerId": p,
                    "endpoint": r.try_get::<&str, _>("endpoint")?,
                    "revision": r.try_get::<i32, _>("revision")?,
                    "generation": r.try_get::<i32, _>("generation")?,
                    "installationGeneration": r.try_get::<i32, _>("installation_generation")?,
                    "peerIdentity": r.try_get::<&str, _>("peer_identity")?,
                    "identityKind": r.try_get::<&str, _>("identity_kind")?,
                }));
            }
        }
        Ok(Entity(json!({"routes": routes})).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

pub(super) async fn connection(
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
        consume(&app.pools.pools, &format!("gateway-connections:{installation}"))?;
        let o = input::object(&req)?;
        let mut errors = Vec::new();
        input::check_keys(
            o,
            &[
                "peerId",
                "revision",
                "generation",
                "installationGeneration",
                "outcome",
                "observedIdentity",
                "observedAt",
            ],
            &mut errors,
        );
        let peer_id = o
            .get("peerId")
            .and_then(Value::as_str)
            .and_then(|s| uuid_param("peerId", s).ok());
        if peer_id.is_none() {
            errors.push(issue("peerId", "must be a UUID"));
        }
        let revision = count(o, "revision", &mut errors);
        let generation = count(o, "generation", &mut errors);
        let inst_gen = count(o, "installationGeneration", &mut errors);
        let outcome = o
            .get("outcome")
            .and_then(Value::as_str)
            .filter(|s| ["connected", "unreachable", "credentialsRequired"].contains(s));
        if outcome.is_none() {
            errors.push(issue(
                "outcome",
                "Invalid option: expected one of \"connected\"|\"unreachable\"|\"credentialsRequired\"",
            ));
        }
        let identity = match o.get("observedIdentity") {
            Some(Value::Null) => None,
            Some(Value::String(s)) if sha(s) => Some(s.clone()),
            _ => {
                errors.push(issue("observedIdentity", "must be a sha256: digest or null"));
                None
            }
        };
        if outcome == Some("connected") && identity.is_none() {
            errors.push(issue("observedIdentity", "a connection names the identity it observed"));
        }
        let observed = observed_at(o, &mut errors);
        let (Some(peer_id), Some(revision), Some(generation), Some(inst_gen), Some(outcome), Some(observed)) =
            (peer_id, revision, generation, inst_gen, outcome, observed)
        else {
            return Err(input::invalid(errors));
        };
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let row = sqlx::query(
            "SELECT outcome, reason FROM auth.worker_gateway_connection($1, $2::text::uuid,
                $3::text::uuid, $4, $5, $6, $7, $8, $9::text::timestamptz)",
        )
        .bind(&digest)
        .bind(&installation)
        .bind(&peer_id)
        .bind(revision)
        .bind(generation)
        .bind(inst_gen)
        .bind(outcome)
        .bind(identity.as_deref())
        .bind(&observed)
        .fetch_optional(&app.db)
        .await?
        .ok_or(Problem::PoolUnauthorized)?;
        match row.try_get::<&str, _>("outcome")? {
            o @ ("recorded" | "fenced") => Ok(Entity(json!({
                "peerId": peer_id,
                "outcome": o,
                "reason": row.try_get::<Option<&str>, _>("reason")?,
            }))
            .into_response()),
            "mismatch" => Err(refused("installation_mismatch", MISMATCH)),
            "unknown_route" => Err(refused(
                "gateway_route_unknown",
                "This installation has no gateway route with this ID. Nothing was recorded.",
            )),
            "invalid_time" => Err(input::invalid(vec![issue(
                "observedAt",
                "must not be in the future or more than 10 minutes old",
            )])),
            _ => Err(input::invalid(vec![issue(
                "(body)",
                "The report is outside the accepted bounds",
            )])),
        }
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok() -> Value {
        json!({"challengeId":"00000000-0000-4000-8000-000000000001",
            "nonce":"a".repeat(43),"endpoint":"wss://gw.example.com","redirected":false,
            "peer":{"identity":format!("sha256:{}", "b".repeat(64)),"identityKind":"tlsCertificate",
                "transport":"wss","protocol":null,"build":null},
            "modes":[],"capabilities":[],"observedAt":"2026-12-08T00:00:00Z"})
    }

    #[test]
    fn a_claim_is_strict_and_never_carries_the_nonce_onward() {
        let c = validate_claim(ok().as_object().unwrap()).unwrap();
        assert_eq!(c.nonce_sha, sha256_text("a".repeat(43).as_bytes()));
        for (path, v) in [
            ("nonce", json!("short")),
            ("redirected", json!("no")),
            ("extra", json!(1)),
            ("modes", json!({})),
        ] {
            let mut b = ok();
            b[path] = v;
            assert!(validate_claim(b.as_object().unwrap()).is_err(), "{path}");
        }
        let mut b = ok();
        b["peer"]["transport"] = json!("ws");
        assert!(validate_claim(b.as_object().unwrap()).is_err());
        let mut b = ok();
        b["peer"]["identity"] = json!("sha256:XYZ");
        assert!(validate_claim(b.as_object().unwrap()).is_err());
    }
}
