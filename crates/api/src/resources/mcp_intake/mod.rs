//! ADR-0224 (Cowork slice 07c): review MCP server definitions before they become connections,
//! and bind OAuth to exactly one connection.
//!
//! - `review`: parse pasted JSON (or a fresh, opted-in installation's sanitized report) as data
//!   into candidates with a disposition each; persist only the sanitized candidates and their
//!   digest; apply the confirmed candidates once, as the reviewer, under current authority.
//! - `oauth`: connection-scoped authorization code + PKCE (S256) with a single-use, expiring
//!   state bound to actor, tenant, connection, issuer and redirect destination. Tokens are sealed
//!   into the company's secret store; responses carry only opaque `vault:` references.
//! - `revoke`: fence the connection and revoke its stored tokens in one transaction, then retry
//!   provider-side cleanup (RFC 7009) with an observable disposition.
//! - `detected`: the opt-in, installation-authenticated metadata reader for detected CLI
//!   configuration. It never grants CLI execution authority.
//!
//! The transport handshake and tool discovery reuse connection verification
//! (`POST /v1/connections/{id}/verify`); granting tools reuses the 07b grant editor.
mod detected;
mod oauth;
mod parse;
mod review;
mod revoke;
use super::*;
use axum::{
    Router,
    routing::{get, post, put},
};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/mcp-intake/preview",
            post(review::preview),
        )
        .route(
            "/v1/companies/{company_id}/mcp-intake/sources",
            get(detected::sources),
        )
        .route(
            "/v1/companies/{company_id}/mcp-intake/{review_id}",
            get(review::read),
        )
        .route(
            "/v1/companies/{company_id}/mcp-intake/{review_id}/apply",
            post(review::apply),
        )
        .route("/v1/connections/{connection_id}/oauth", get(oauth::read))
        .route(
            "/v1/connections/{connection_id}/oauth/start",
            post(oauth::start),
        )
        .route(
            "/v1/connections/{connection_id}/oauth/callback",
            post(oauth::callback),
        )
        .route(
            "/v1/connections/{connection_id}/oauth/revoke",
            post(revoke::revoke),
        )
        .route(
            "/v1/worker-pools/{pool_id}/installations/{installation_id}/mcp-config-intake",
            put(detected::opt_in),
        )
        .route(
            "/v1/worker-pools/installations/{installation_id}/mcp-config",
            post(detected::report),
        )
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ` in SQL, as every other read model formats it.
macro_rules! iso {
    () => {
        r#"'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'"#
    };
}
pub(super) use iso;

pub(super) fn conflict(code: &'static str, detail: impl Into<String>) -> Problem {
    Problem::CodedConflict(code, detail.into(), None)
}

/// `sha256:<hex>` of bytes.
pub(super) fn sha256(bytes: &[u8]) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, bytes))
    )
}

/// `n` random bytes, base64url without padding.
pub(super) fn random_token(n: usize) -> Result<String, Problem> {
    use base64::Engine;
    use ring::rand::SecureRandom;
    let mut buf = vec![0u8; n];
    ring::rand::SystemRandom::new()
        .fill(&mut buf)
        .map_err(|_| Problem::Internal)?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf))
}
