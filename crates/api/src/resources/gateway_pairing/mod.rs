//! ADR-0241 (Cowork slice 12c): pair, test and revoke a remote OpenClaw gateway route on one
//! enrolled private installation. Owners and admins (`policy.manage`) list the installation's
//! routes and read one (`read`), issue a five-minute single-use pairing challenge for an approved
//! `wss://` endpoint (`challenge`), record a mode test of the pinned peer (`mode_tests`) and
//! disconnect or revoke a route (`revoke`). The installation claims a challenge after its own
//! outbound connection, lists its paired routes and reports each reconnect, always with its own
//! credential (`worker`).
//!
//! Live remote OpenClaw use is not qualified: no gateway protocol, broker mediation or bounded
//! task has been proven against a real peer. Every mode test is decided on its checks and
//! recorded as `refused` (migration 0235 admits nothing else from the API), and nothing is
//! dispatched to a gateway. ADR-0045's execution restriction holds for every route.
mod challenge;
mod mode_tests;
mod read;
mod revoke;
mod worker;
use super::*;
use axum::{
    Router,
    routing::{get, post},
};
use serde_json::{Value, json};
use sqlx::Row;

pub(crate) const TRANSPORT: &str = "wss";

/// Why live remote use is disabled (shown on every read, recorded with every refused test).
pub(crate) const LIVE_DISABLED: &str = "Live remote OpenClaw use is disabled: the gateway protocol, broker mediation of the peer's model and tool effects, and a bounded task against a real peer are not qualified.";

/// The platform-wide proofs a live mode test needs; none is met in this build.
const PLATFORM_PROOFS: [(&str, &str); 2] = [
    (
        "liveTransportQualified",
        "The OpenClaw gateway protocol over the private worker's outbound transport is not qualified against a real peer.",
    ),
    (
        "brokerMediation",
        "The peer's model, tool and command effects are not mediated by the platform broker (queue 2b).",
    ),
];

pub fn router() -> Router<App> {
    let inst = "/v1/worker-pools/{pool_id}/installations/{installation_id}/gateways";
    Router::new()
        .route(inst, get(read::list).post(challenge::create))
        .route(&format!("{inst}/{{peer_id}}"), get(read::detail))
        .route(
            &format!("{inst}/{{peer_id}}/tests"),
            post(mode_tests::create),
        )
        .route(
            &format!("{inst}/{{peer_id}}/revocation"),
            post(revoke::revoke),
        )
        .route(
            "/v1/worker-pools/installations/{installation_id}/gateway-claims",
            post(worker::claim),
        )
        .route(
            "/v1/worker-pools/installations/{installation_id}/gateways",
            get(worker::routes),
        )
        .route(
            "/v1/worker-pools/installations/{installation_id}/gateway-connections",
            post(worker::connection),
        )
}

pub(crate) fn sha256_text(bytes: &[u8]) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, bytes).as_ref())
    )
}

/// The approved endpoint, normalized: `wss://host[:port][/path]` with a lower-case host, no
/// credentials, query or fragment, no default port, no trailing slash and no `.`/`..` or empty
/// path segments. The installation must connect to exactly this text.
pub(crate) fn normalize_endpoint(raw: &str) -> Result<String, &'static str> {
    let raw = raw.trim();
    if raw.len() > 512 || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("must be at most 512 characters without spaces or control characters");
    }
    if !raw.to_ascii_lowercase().starts_with("wss://") {
        return Err("must be a wss:// URL (TLS is required)");
    }
    let rest = &raw[6..];
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let path_part = &rest[authority_end..];
    if path_part.contains('?') || path_part.contains('#') {
        return Err("must not have a query or fragment");
    }
    let trimmed = path_part.trim_end_matches('/');
    if trimmed
        .split('/')
        .skip(1)
        .any(|s| s.is_empty() || s == "." || s == "..")
    {
        return Err("must not have empty, . or .. path segments");
    }
    let url = url::Url::parse(raw).map_err(|_| "must be a valid URL")?;
    if url.scheme() != "wss" {
        return Err("must be a wss:// URL (TLS is required)");
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("must not contain credentials");
    }
    let host = match url.host() {
        Some(url::Host::Domain(d)) => d.to_ascii_lowercase(),
        Some(url::Host::Ipv4(ip)) => ip.to_string(),
        _ => return Err("must name a DNS host or IPv4 address"),
    };
    let label_ok = |l: &str| {
        !l.is_empty()
            && l.len() <= 63
            && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            && !l.starts_with('-')
            && !l.ends_with('-')
    };
    if host.len() > 253 || !host.split('.').all(label_ok) {
        return Err("must name a valid host");
    }
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    let path = url.path().trim_end_matches('/');
    let path_ok = path
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"._~!$&'()*+,;=:@%/-".contains(&b));
    if !path_ok {
        return Err("has characters not allowed in a path");
    }
    let out = format!("wss://{host}{port}{path}");
    if out.len() > 512 {
        return Err("must be at most 512 characters");
    }
    Ok(out)
}

/// The text an operator carries to the installation's host. It holds the single-use nonce, which
/// is never stored (only its digest is).
pub(crate) fn pairing_text(
    installation: &str,
    challenge: &str,
    endpoint: &str,
    nonce: &str,
) -> String {
    format!("aicos-gateway-pair/v1 {installation} {challenge} {endpoint} {nonce}")
}

/// The challenge digest: over everything a claim is bound to.
#[allow(clippy::too_many_arguments)]
pub(crate) fn challenge_digest(
    challenge: &str,
    installation: &str,
    installation_generation: i32,
    peer: &str,
    endpoint: &str,
    generation: i32,
    nonce_sha256: &str,
    expires_at: &str,
    refs: &Value,
) -> String {
    sha256_text(
        json!({
            "challengeId": challenge,
            "installationId": installation,
            "installationGeneration": installation_generation,
            "peerId": peer,
            "endpoint": endpoint,
            "generation": generation,
            "nonceSha256": nonce_sha256,
            "expiresAt": expires_at,
            "credentialReferences": refs,
        })
        .to_string()
        .as_bytes(),
    )
}

/// The installation of a pool: company, status, generation (its `version`) and whether online.
pub(crate) struct Installation {
    pub(crate) company: String,
    pub(crate) active: bool,
    pub(crate) generation: i32,
    pub(crate) online: bool,
    pub(crate) checked: String,
}
impl Installation {
    pub(crate) async fn load(tx: &mut Tx, pool: &str, installation: &str) -> Result<Self, Problem> {
        let r = sqlx::query(
            r#"SELECT i.company_id::text AS company, i.version,
                (i.status='active' AND p.status='active') AS active,
                coalesce(i.status='active' AND p.status='active'
                         AND i.last_seen_at>now()-interval '120 seconds',false) AS online,
                to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS checked
               FROM worker_installations i
               JOIN worker_pools p ON p.tenant_id=i.tenant_id AND p.id=i.pool_id
              WHERE i.pool_id=$1::text::uuid AND i.id=$2::text::uuid"#,
        )
        .bind(pool)
        .bind(installation)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
        Ok(Self {
            company: r.try_get("company")?,
            active: r.try_get("active")?,
            generation: r.try_get("version")?,
            online: r.try_get("online")?,
            checked: r.try_get("checked")?,
        })
    }
}

/// Why the pinned credential references are not current (None: they are).
pub(crate) async fn refs_drift(tx: &mut Tx, refs: &Value) -> Result<Option<String>, Problem> {
    for r in refs.as_array().into_iter().flatten() {
        let row = sqlx::query("SELECT status, version FROM tenant_secrets WHERE id=$1::text::uuid")
            .bind(r["secretId"].as_str().unwrap_or_default())
            .fetch_optional(&mut **tx)
            .await?;
        let name = r["secretName"].as_str().unwrap_or_default();
        match row {
            None => return Ok(Some(format!("Secret {name} no longer exists; pair again."))),
            Some(s) if s.try_get::<&str, _>("status")? != "active" => {
                return Ok(Some(format!("Secret {name} is revoked; pair again.")));
            }
            Some(s)
                if Some(i64::from(s.try_get::<i32, _>("version")?)) != r["version"].as_i64() =>
            {
                return Ok(Some(format!(
                    "Secret {name} changed since the route pinned version {}; pair again to review it.",
                    r["version"]
                )));
            }
            Some(_) => {}
        }
    }
    Ok(None)
}

/// What a route's latest reconnect said (for the current revision and generation).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Connection {
    None,
    Connected,
    Unreachable,
    IdentityChanged,
    CredentialsRequired,
}
impl Connection {
    pub(crate) fn of(outcome: Option<&str>) -> Self {
        match outcome {
            Some("connected") => Self::Connected,
            Some("unreachable") => Self::Unreachable,
            Some("identityChanged") => Self::IdentityChanged,
            Some("credentialsRequired") => Self::CredentialsRequired,
            _ => Self::None,
        }
    }
}

/// The route state an operator may conclude now (`GatewayPeerState`).
pub(crate) fn state(
    status: &str,
    installation_active: bool,
    online: bool,
    open_challenge: bool,
    connection: Connection,
) -> &'static str {
    match status {
        "revoked" => return "revoked",
        "disconnected" if open_challenge => return "awaitingClaim",
        "disconnected" => return "disconnected",
        _ => {}
    }
    if !installation_active {
        return "installationRevoked";
    }
    if status == "pending" {
        return if open_challenge {
            "awaitingClaim"
        } else {
            "challengeExpired"
        };
    }
    match connection {
        Connection::IdentityChanged => "identityChanged",
        _ if !online => "installationOffline",
        Connection::Unreachable => "unreachable",
        Connection::CredentialsRequired => "credentialsRequired",
        _ => "paired",
    }
}

/// The prerequisite checks of a mode test of the route's current revision now.
pub(crate) fn checks(
    installation_active: bool,
    online: bool,
    fence: Option<&str>,
    connection: Connection,
    refs_current: Option<&str>,
) -> Vec<Value> {
    let mut out = vec![
        json!({"check":"installationActive","met":installation_active,"observedBy":"platform",
            "detail": if installation_active { "The installation and its pool are active." }
                      else { "The installation or its pool is revoked." }}),
        json!({"check":"installationOnline","met":online,"observedBy":"platform",
            "detail": if online { "The installation sent a heartbeat within the last 120 seconds." }
                      else { "The installation has not sent a heartbeat within the last 120 seconds." }}),
        match fence {
            None => json!({"check":"routeCurrent","met":true,"observedBy":"platform",
                "detail":"The route is paired at its current revision and generation."}),
            Some(r) => json!({"check":"routeCurrent","met":false,"observedBy":"platform",
                "detail": format!("The route is fenced ({r}).")}),
        },
        match connection {
            Connection::Connected => json!({"check":"peerIdentityConfirmed","met":true,
                "observedBy":"customerHost",
                "detail":"The installation's latest reconnect observed the pinned peer identity; the platform did not observe the peer itself."}),
            Connection::IdentityChanged => json!({"check":"peerIdentityConfirmed","met":false,
                "observedBy":"customerHost",
                "detail":"The installation observed another peer identity than the one pinned. Pair again."}),
            Connection::Unreachable => json!({"check":"peerIdentityConfirmed","met":false,
                "observedBy":"customerHost",
                "detail":"The installation could not reach the gateway at its latest reconnect."}),
            Connection::CredentialsRequired => json!({"check":"peerIdentityConfirmed","met":false,
                "observedBy":"customerHost",
                "detail":"The gateway asked for credentials the route does not hold."}),
            Connection::None => json!({"check":"peerIdentityConfirmed","met":false,
                "observedBy":"notObserved",
                "detail":"The installation has not reported a reconnect of this revision yet."}),
        },
        match refs_current {
            None => json!({"check":"credentialsCurrent","met":true,"observedBy":"platform",
                "detail":"Every referenced secret is active at the version the route pinned."}),
            Some(why) => json!({"check":"credentialsCurrent","met":false,"observedBy":"platform",
                "detail": why}),
        },
    ];
    for (check, detail) in PLATFORM_PROOFS {
        out.push(json!({"check":check,"met":false,"observedBy":"notObserved","detail":detail}));
    }
    out
}

/// The stable code of the first unmet check, and the bounded refusal reason.
pub(crate) fn refusal(checks: &[Value]) -> (&'static str, String) {
    let unmet: Vec<&Value> = checks.iter().filter(|c| c["met"] != true).collect();
    let Some(first) = unmet.first() else {
        return ("live_use_disabled", LIVE_DISABLED.to_owned());
    };
    let code = match first["check"].as_str().unwrap_or_default() {
        "installationActive" => "installation_inactive",
        "installationOnline" => "installation_offline",
        "routeCurrent" => "route_fenced",
        "peerIdentityConfirmed" => "peer_unconfirmed",
        "credentialsCurrent" => "credentials_changed",
        "liveTransportQualified" => "transport_unqualified",
        "brokerMediation" => "broker_unqualified",
        _ => "prerequisites_unmet",
    };
    let reason = format!(
        "{} of {} prerequisites unmet. {}",
        unmet.len(),
        checks.len(),
        first["detail"].as_str().unwrap_or_default()
    );
    (code, reason.chars().take(500).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoints_are_normalized_or_refused() {
        for (raw, want) in [
            ("wss://Gateway.Example.com", "wss://gateway.example.com"),
            (
                "wss://gateway.example.com:443/",
                "wss://gateway.example.com",
            ),
            (
                "wss://gw.example.com:8443/openclaw/",
                "wss://gw.example.com:8443/openclaw",
            ),
            ("  wss://10.0.0.5:18789  ", "wss://10.0.0.5:18789"),
        ] {
            assert_eq!(normalize_endpoint(raw).as_deref(), Ok(want), "{raw}");
        }
        for raw in [
            "ws://gateway.example.com",
            "https://gateway.example.com",
            "wss://user:pw@gateway.example.com",
            "wss://gateway.example.com/?token=x",
            "wss://gateway.example.com/#x",
            "wss://gateway.example.com/a/../b",
            "wss://gateway.example.com/a//b",
            "wss://[::1]:18789",
            "wss://bad_host.example.com",
            "wss://gateway.example.com/a b",
        ] {
            assert!(normalize_endpoint(raw).is_err(), "{raw}");
        }
    }

    #[test]
    fn the_challenge_digest_binds_every_field() {
        let d = |g: i32, ig: i32, e: &str| {
            challenge_digest("c", "i", ig, "p", e, g, "sha256:n", "t", &json!([]))
        };
        let base = d(1, 1, "wss://a");
        assert_eq!(base, d(1, 1, "wss://a"));
        assert_ne!(base, d(2, 1, "wss://a"));
        assert_ne!(base, d(1, 2, "wss://a"));
        assert_ne!(base, d(1, 1, "wss://b"));
        assert!(pairing_text("i", "c", "wss://a", "n").starts_with("aicos-gateway-pair/v1 i c "));
    }

    #[test]
    fn nothing_unobserved_is_met_and_states_are_distinct() {
        let c = checks(true, true, None, Connection::Connected, None);
        assert_eq!(c.len(), 7);
        assert!(c[..5].iter().all(|c| c["met"] == true));
        assert!(
            c[5..]
                .iter()
                .all(|c| c["met"] == false && c["observedBy"] == "notObserved")
        );
        assert_eq!(refusal(&c).0, "transport_unqualified");
        assert_eq!(
            refusal(&checks(
                true,
                true,
                Some("revoked"),
                Connection::Connected,
                None
            ))
            .0,
            "route_fenced"
        );
        assert_eq!(
            refusal(&checks(true, true, None, Connection::None, None)).0,
            "peer_unconfirmed"
        );
        assert_eq!(
            state("revoked", true, true, false, Connection::None),
            "revoked"
        );
        assert_eq!(
            state("pending", true, true, true, Connection::None),
            "awaitingClaim"
        );
        assert_eq!(
            state("pending", true, true, false, Connection::None),
            "challengeExpired"
        );
        assert_eq!(
            state("paired", true, false, false, Connection::None),
            "installationOffline"
        );
        assert_eq!(
            state("paired", true, true, false, Connection::IdentityChanged),
            "identityChanged"
        );
        assert_eq!(
            state("paired", true, true, false, Connection::Unreachable),
            "unreachable"
        );
        assert_eq!(
            state("paired", true, true, false, Connection::CredentialsRequired),
            "credentialsRequired"
        );
        assert_eq!(
            state("paired", true, true, false, Connection::Connected),
            "paired"
        );
        assert_eq!(
            state("paired", false, false, false, Connection::None),
            "installationRevoked"
        );
        assert_eq!(
            state("disconnected", true, true, false, Connection::None),
            "disconnected"
        );
    }
}
