//! Connection-scoped OAuth 2.1 authorization code + PKCE (S256) for one MCP connection.
//!
//! `start` discovers the authorization server from the MCP server's protected resource metadata
//! (RFC 9728) and the server's own metadata (RFC 8414), and records a single-use attempt bound to
//! actor, tenant, connection, issuer, client and redirect destination. `callback` re-checks the
//! caller's current authority, consumes the attempt before exchanging the code, and seals the
//! tokens into the company's secret store. Responses carry only opaque `vault:` references.
use super::{conflict, iso, random_token, sha256};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    identity::user_tx,
    resources::{Tx, change::Change, input, scope, uuid_param},
    tenants::{issue, type_name},
};
use aicos_outbound::{Failure, Request as Outbound, policy::Policy};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use base64::Engine;
use serde_json::{Map, Value, json};
use sqlx::{Row, postgres::PgRow};
use url::Url;

const TIMEOUT_MS: u64 = 10_000;
const METADATA_CAP: usize = 64 * 1024;
const ATTEMPT_MINUTES: i32 = 10;

/// The env var listing the web origins an authorization may return to (comma-separated).
pub(super) const REDIRECT_ORIGINS: &str = "MCP_OAUTH_REDIRECT_ORIGINS";

/// The connection a request is about, with what OAuth needs from it.
pub(super) struct Target {
    pub(super) company: String,
    pub(super) endpoint: String,
    pub(super) policy: Policy,
}

pub(super) async fn target(
    app: &App,
    tx: &mut Tx,
    key: &str,
    lock: bool,
) -> Result<Target, Problem> {
    let row = sqlx::query(if lock {
        "SELECT company_id::text, provider, status, config::text, allow_private_network
           FROM connections WHERE id=$1::text::uuid FOR UPDATE"
    } else {
        "SELECT company_id::text, provider, status, config::text, allow_private_network
           FROM connections WHERE id=$1::text::uuid"
    })
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    if row.try_get::<&str, _>("provider")? != "mcp" {
        return Err(Problem::ResourceConflict(
            "Only MCP connections are authorized with OAuth here.",
        ));
    }
    if row.try_get::<&str, _>("status")? == "revoked" {
        return Err(Problem::ResourceConflict("This connection is revoked."));
    }
    let config: Value =
        serde_json::from_str(row.try_get("config")?).map_err(|_| Problem::Internal)?;
    let allow = app.loopback_integrations && row.try_get::<bool, _>("allow_private_network")?;
    Ok(Target {
        company: row.try_get("company_id")?,
        endpoint: config["endpointUrl"]
            .as_str()
            .ok_or(Problem::Internal)?
            .to_owned(),
        policy: Policy {
            allow_private: allow,
            allow_loopback: allow,
        },
    })
}

/// A short, safe description of a network failure (never a response body).
pub(super) fn failure_text(e: &Failure) -> String {
    match e {
        Failure::Refused(m) => format!("refused by the network policy ({})", clip(m)),
        Failure::Unavailable(m) => format!("unreachable ({})", clip(m)),
        Failure::TooLarge(n) => format!("the response is larger than {n} bytes"),
    }
}

fn clip(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).take(200).collect()
}

/// An OAuth `error` code, only when it is a plain token (RFC 6749 §5.2 charset, short).
pub(super) fn error_code(v: &Value) -> Option<String> {
    v["error"].as_str().and_then(|s| {
        ((1..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
            .then(|| s.to_owned())
    })
}

pub(super) async fn send(
    app: &App,
    policy: Policy,
    method: &str,
    url: &str,
    form: Option<String>,
) -> Result<(u16, Value), Failure> {
    let mut headers = vec![("accept".to_owned(), "application/json".to_owned())];
    if form.is_some() {
        headers.push((
            "content-type".to_owned(),
            "application/x-www-form-urlencoded".to_owned(),
        ));
    }
    let res = app
        .outbound
        .send(Outbound {
            url: url.to_owned(),
            method: method.to_owned(),
            headers,
            body: form.map(String::into_bytes),
            policy,
            timeout_ms: TIMEOUT_MS,
            max_bytes: METADATA_CAP,
            truncate: false,
            resolved: None,
        })
        .await?;
    let body = serde_json::from_slice(&res.body).unwrap_or(Value::Null);
    Ok((res.status, body))
}

/// An endpoint the authorization server names: https, or http only where private targets are
/// allowed for this connection.
fn endpoint_ok(s: &str, policy: Policy) -> bool {
    Url::parse(s).is_ok_and(|u| {
        u.host().is_some()
            && u.fragment().is_none()
            && (u.scheme() == "https" || (u.scheme() == "http" && policy.allow_loopback))
    })
}

fn well_known(base: &Url, suffix: &str) -> String {
    let path = base.path().trim_end_matches('/');
    format!(
        "{}/.well-known/{suffix}{path}",
        base.origin().ascii_serialization()
    )
}

pub(super) struct Server {
    pub(super) issuer: String,
    authorization: String,
    token: String,
    revocation: Option<String>,
    iss_param: bool,
}

/// RFC 9728 then RFC 8414 discovery. Every failure is `mcp_oauth_discovery_failed`.
async fn discover(app: &App, t: &Target) -> Result<Server, Problem> {
    let fail = |why: String| conflict("mcp_oauth_discovery_failed", why);
    let resource = Url::parse(&t.endpoint).map_err(|_| Problem::Internal)?;
    let mut prm = None;
    let mut tried = vec![well_known(&resource, "oauth-protected-resource")];
    if resource.path() != "/" {
        tried.push(format!(
            "{}/.well-known/oauth-protected-resource",
            resource.origin().ascii_serialization()
        ));
    }
    let mut last = String::from("no protected resource metadata");
    for url in &tried {
        match send(app, t.policy, "GET", url, None).await {
            Ok((200, body)) if body.is_object() => {
                prm = Some(body);
                break;
            }
            Ok((status, _)) => last = format!("protected resource metadata answered HTTP {status}"),
            Err(e) => last = format!("protected resource metadata {}", failure_text(&e)),
        }
    }
    let prm = prm.ok_or_else(|| {
        fail(format!(
            "The MCP server does not publish OAuth protected resource metadata (RFC 9728): {last}."
        ))
    })?;
    if let Some(r) = prm["resource"].as_str()
        && r.trim_end_matches('/') != t.endpoint.trim_end_matches('/')
        && r.trim_end_matches('/') != resource.origin().ascii_serialization()
    {
        return Err(fail(
            "The protected resource metadata names a different resource than this connection."
                .into(),
        ));
    }
    let issuer = prm["authorization_servers"]
        .as_array()
        .and_then(|a| a.first())
        .and_then(Value::as_str)
        .filter(|s| s.len() <= 500 && endpoint_ok(s, t.policy))
        .ok_or_else(|| {
            fail("The protected resource metadata names no usable authorization server.".into())
        })?
        .to_owned();
    let issuer_url = Url::parse(&issuer).map_err(|_| Problem::Internal)?;
    let mut meta = None;
    for url in [
        well_known(&issuer_url, "oauth-authorization-server"),
        format!(
            "{}/.well-known/openid-configuration",
            issuer.trim_end_matches('/')
        ),
    ] {
        if let Ok((200, body)) = send(app, t.policy, "GET", &url, None).await
            && body.is_object()
        {
            meta = Some(body);
            break;
        }
    }
    let meta = meta
        .ok_or_else(|| fail("The authorization server publishes no metadata (RFC 8414).".into()))?;
    if meta["issuer"].as_str() != Some(issuer.as_str()) {
        return Err(fail(
            "The authorization server metadata names a different issuer.".into(),
        ));
    }
    let named = |k: &str| {
        meta[k]
            .as_str()
            .filter(|s| s.len() <= 1000 && endpoint_ok(s, t.policy))
            .map(str::to_owned)
    };
    let (Some(authorization), Some(token)) =
        (named("authorization_endpoint"), named("token_endpoint"))
    else {
        return Err(fail(
            "The authorization server metadata lacks a usable authorization or token endpoint."
                .into(),
        ));
    };
    if !meta["code_challenge_methods_supported"]
        .as_array()
        .is_some_and(|a| a.iter().any(|m| m == "S256"))
    {
        return Err(fail(
            "The authorization server does not advertise PKCE with S256.".into(),
        ));
    }
    Ok(Server {
        issuer,
        authorization,
        token,
        revocation: named("revocation_endpoint"),
        iss_param: meta["authorization_response_iss_parameter_supported"] == true,
    })
}

fn redirect_ok(uri: &str, tenant: &str, company: &str) -> Result<(), Problem> {
    let allowed = std::env::var(REDIRECT_ORIGINS).unwrap_or_default();
    let origins: Vec<&str> = allowed
        .split(',')
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .collect();
    if origins.is_empty() {
        return Err(conflict(
            "mcp_oauth_not_configured",
            "OAuth for MCP connections is not configured on this deployment (MCP_OAUTH_REDIRECT_ORIGINS).",
        ));
    }
    let expected = format!("/t/{tenant}/c/{company}/integrations/mcp/intake/oauth/callback");
    let ok = Url::parse(uri).is_ok_and(|u| {
        origins.contains(&u.origin().ascii_serialization().as_str())
            && u.path() == expected
            && u.query().is_none()
            && u.fragment().is_none()
    });
    if ok {
        Ok(())
    } else {
        Err(input::invalid(vec![issue(
            "redirectUri",
            "must be this company's MCP intake callback on an allowed web origin",
        )]))
    }
}

fn token_like(
    v: Option<&Value>,
    key: &str,
    min: usize,
    max: usize,
    errors: &mut Vec<Value>,
) -> Option<String> {
    match v {
        Some(Value::String(s))
            if (min..=max).contains(&s.len()) && s.bytes().all(|b| (0x21..0x7f).contains(&b)) =>
        {
            Some(s.clone())
        }
        v => {
            errors.push(issue(
                key,
                &format!(
                    "Invalid input: expected a token string, received {}",
                    type_name(v)
                ),
            ));
            None
        }
    }
}

struct StartInput {
    client: String,
    redirect: String,
    review: Option<String>,
    scope: Option<String>,
}

fn start_input(obj: &Map<String, Value>) -> Result<StartInput, Problem> {
    let mut errors = Vec::new();
    input::check_keys(
        obj,
        &["clientId", "redirectUri", "reviewId", "scope"],
        &mut errors,
    );
    let client = obj.get("clientId").and_then(Value::as_str).filter(|s| {
        (1..=200).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._:~-".contains(&b))
    });
    if client.is_none() {
        errors.push(issue(
            "clientId",
            "must be 1-200 characters: letters, digits and . _ : ~ -",
        ));
    }
    let redirect = obj
        .get("redirectUri")
        .and_then(Value::as_str)
        .filter(|s| s.len() <= 1000);
    if redirect.is_none() {
        errors.push(issue("redirectUri", "must be a URL"));
    }
    let review = match obj.get("reviewId") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let parsed = v
                .as_str()
                .and_then(crate::http::parsed_uuid)
                .map(|u| u.to_string());
            if parsed.is_none() {
                errors.push(issue("reviewId", "Invalid UUID"));
            }
            parsed
        }
    };
    let scope = match obj.get("scope") {
        None | Some(Value::Null) => None,
        Some(Value::String(s))
            if (1..=500).contains(&s.len())
                && s.split(' ').all(|p| {
                    !p.is_empty()
                        && p.bytes()
                            .all(|b| (0x21..0x7f).contains(&b) && b != b'"' && b != b'\\')
                }) =>
        {
            Some(s.clone())
        }
        Some(_) => {
            errors.push(issue("scope", "must be space-separated scope tokens"));
            None
        }
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(StartInput {
        client: client.ok_or(Problem::Internal)?.to_owned(),
        redirect: redirect.ok_or(Problem::Internal)?.to_owned(),
        review,
        scope,
    })
}

pub(super) async fn start(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    run_start(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn run_start(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "integration.manage").await?;
    let key = uuid_param("connectionId", key)?;
    let input = start_input(input::object(&req)?)?;
    let t = target(app, &mut ctx.tx, &key, false).await?;
    if app.keyring.is_none() {
        return Err(Problem::StoreDisabled);
    }
    redirect_ok(&input.redirect, &ctx.tenant, &t.company)?;
    if let Some(review) = &input.review {
        let linked: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM mcp_intake_connections
               WHERE review_id=$1::text::uuid AND connection_id=$2::text::uuid)",
        )
        .bind(review)
        .bind(&key)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if !linked {
            return Err(input::invalid(vec![issue(
                "reviewId",
                "this connection was not created by that review",
            )]));
        }
    }
    // Release the transaction while the remote metadata is fetched.
    ctx.tx.commit().await?;
    let server = discover(app, &t).await?;
    let state = random_token(32)?;
    let verifier = random_token(32)?;
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(ring::digest::digest(
        &ring::digest::SHA256,
        verifier.as_bytes(),
    ));
    let state_hash = sha256(state.as_bytes())[7..].to_owned();
    let mut tx = user_tx(app, &ctx.user).await?;
    sqlx::query("SELECT set_config('app.tenant_id',$1,true)")
        .bind(&ctx.tenant)
        .execute(&mut *tx)
        .await?;
    let row = sqlx::query(concat!(
        "INSERT INTO mcp_oauth_attempts (tenant_id,company_id,connection_id,actor_id,review_id,
           state_sha256,code_verifier,issuer,authorization_endpoint,token_endpoint,
           revocation_endpoint,issuer_in_response,client_id,redirect_uri,resource,scope,expires_at)
         SELECT $1::text::uuid,company_id,id,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7,$8,$9,$10,
           $11,$12,$13,$14,now()+make_interval(mins=>$15)
           FROM connections WHERE id=$16::text::uuid AND status<>'revoked'
         RETURNING id::text, to_char(expires_at AT TIME ZONE 'UTC',",
        iso!(),
        ") AS expires"
    ))
    .bind(&ctx.tenant)
    .bind(&ctx.user)
    .bind(&input.review)
    .bind(&state_hash)
    .bind(&verifier)
    .bind(&server.issuer)
    .bind(&server.authorization)
    .bind(&server.token)
    .bind(&server.revocation)
    .bind(server.iss_param)
    .bind(&input.client)
    .bind(&input.redirect)
    .bind(&t.endpoint)
    .bind(&input.scope)
    .bind(ATTEMPT_MINUTES)
    .bind(&key)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(Problem::ResourceConflict(
        "This connection was revoked meanwhile.",
    ))?;
    let attempt: String = row.try_get("id")?;
    let mut url = Url::parse(&server.authorization).map_err(|_| Problem::Internal)?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("response_type", "code")
            .append_pair("client_id", &input.client)
            .append_pair("redirect_uri", &input.redirect)
            .append_pair("state", &state)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("resource", &t.endpoint);
        if let Some(s) = &input.scope {
            q.append_pair("scope", s);
        }
    }
    let metadata = json!({"attemptId":attempt,"issuer":server.issuer,"clientId":input.client});
    let mut payload = metadata.clone();
    payload["id"] = json!(key);
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "connection",
        version: 1,
    }
    .record(
        &mut tx,
        "connection.oauth_started",
        "ConnectionOAuthStarted",
        metadata,
        payload,
    )
    .await?;
    tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        Entity(json!({
            "attemptId": attempt,
            "connectionId": key,
            "issuer": server.issuer,
            "authorizationUrl": url.to_string(),
            "expiresAt": row.try_get::<&str, _>("expires")?,
        })),
    )
        .into_response())
}

struct CallbackInput {
    state: String,
    code: Option<String>,
    error: Option<String>,
    iss: Option<String>,
}

fn callback_input(obj: &Map<String, Value>) -> Result<CallbackInput, Problem> {
    let mut errors = Vec::new();
    input::check_keys(obj, &["state", "code", "error", "iss"], &mut errors);
    let state = token_like(obj.get("state"), "state", 16, 200, &mut errors);
    let code = obj
        .get("code")
        .and_then(|v| token_like(Some(v), "code", 1, 2000, &mut errors));
    let error = obj
        .get("error")
        .and_then(|v| token_like(Some(v), "error", 1, 100, &mut errors));
    let iss = obj
        .get("iss")
        .and_then(|v| token_like(Some(v), "iss", 1, 500, &mut errors));
    if code.is_some() == error.is_some() && obj.contains_key("code") == obj.contains_key("error") {
        errors.push(issue("code", "exactly one of code or error is required"));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(CallbackInput {
        state: state.ok_or(Problem::Internal)?,
        code,
        error,
        iss,
    })
}

/// The name of a connection's OAuth secret in its company's store (`_R` for the refresh token).
pub(super) fn secret_name(connection: &str, refresh: bool) -> String {
    format!(
        "MCP_OAUTH_{}{}",
        connection.replace('-', "").to_ascii_uppercase(),
        if refresh { "_R" } else { "" }
    )
}

/// Seal a value into the company's secret store under `name` (a new secret or its next version).
pub(super) async fn seal(
    app: &App,
    tx: &mut Tx,
    tenant: &str,
    company: &str,
    name: &str,
    value: &str,
    user: &str,
) -> Result<(), Problem> {
    let ring = app.keyring.as_ref().ok_or(Problem::StoreDisabled)?;
    let current: Option<i32> = sqlx::query_scalar(
        "SELECT version FROM tenant_secrets WHERE company_id=$1::text::uuid AND name=$2 FOR UPDATE",
    )
    .bind(company)
    .bind(name)
    .fetch_optional(&mut **tx)
    .await?;
    let version = current.map_or(Ok(1), |v| v.checked_add(1).ok_or(Problem::Internal))?;
    let sealed = ring
        .seal(
            &aicos_vault::Binding {
                tenant,
                company,
                name,
                version,
            },
            value.as_bytes(),
        )
        .map_err(|_| Problem::Internal)?;
    if current.is_some() {
        sqlx::query(
            "UPDATE tenant_secrets SET status='active',version=$3,value_ct=$4,data_key_ct=$5,
               key_version=$6,updated_by=$7::text::uuid,revoked_at=NULL,revoked_by=NULL
             WHERE company_id=$1::text::uuid AND name=$2",
        )
        .bind(company)
        .bind(name)
        .bind(version)
        .bind(sealed.value)
        .bind(sealed.data_key)
        .bind(ring.current())
        .bind(user)
        .execute(&mut **tx)
        .await?;
    } else {
        sqlx::query(
            "INSERT INTO tenant_secrets (tenant_id,company_id,name,value_ct,data_key_ct,key_version,
               created_by,updated_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7::text::uuid,$7::text::uuid)",
        )
        .bind(tenant)
        .bind(company)
        .bind(name)
        .bind(sealed.value)
        .bind(sealed.data_key)
        .bind(ring.current())
        .bind(user)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

/// Revoke one stored secret (its value is erased; the next resolution fails).
pub(super) async fn revoke_secret(
    tx: &mut Tx,
    company: &str,
    name: &str,
    user: &str,
) -> Result<(), Problem> {
    sqlx::query(
        "UPDATE tenant_secrets SET status='revoked',version=version+1,value_ct=NULL,data_key_ct=NULL,
           key_version=NULL,revoked_at=now(),revoked_by=$3::text::uuid,updated_by=$3::text::uuid
         WHERE company_id=$1::text::uuid AND name=$2 AND status='active'",
    )
    .bind(company)
    .bind(name)
    .bind(user)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn callback(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    run_callback(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn set_outcome(
    app: &App,
    user: &str,
    tenant: &str,
    attempt: &str,
    outcome: &str,
) -> Result<(), Problem> {
    let mut tx = user_tx(app, user).await?;
    sqlx::query("SELECT set_config('app.tenant_id',$1,true)")
        .bind(tenant)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE mcp_oauth_attempts SET outcome=$2 WHERE id=$1::text::uuid AND outcome='pending'",
    )
    .bind(attempt)
    .bind(outcome)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn run_callback(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "integration.manage").await?;
    let key = uuid_param("connectionId", key)?;
    let input = callback_input(input::object(&req)?)?;
    if app.keyring.is_none() {
        return Err(Problem::StoreDisabled);
    }
    let state_hash = sha256(input.state.as_bytes())[7..].to_owned();
    let row = sqlx::query(
        "SELECT id::text, connection_id::text, actor_id::text, review_id::text, company_id::text,
           consumed_at IS NOT NULL AS consumed, expires_at<=now() AS expired, issuer,
           issuer_in_response, token_endpoint, revocation_endpoint, client_id, redirect_uri,
           resource, code_verifier
         FROM mcp_oauth_attempts WHERE state_sha256=$1 FOR UPDATE",
    )
    .bind(&state_hash)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or_else(|| {
        conflict(
            "mcp_oauth_state_invalid",
            "This authorization response does not match any authorization started in this organization.",
        )
    })?;
    if row.try_get::<&str, _>("actor_id")? != ctx.user {
        return Err(conflict(
            "mcp_oauth_wrong_actor",
            "This authorization was started by someone else; only they can complete it.",
        ));
    }
    if row.try_get::<&str, _>("connection_id")? != key {
        return Err(conflict(
            "mcp_oauth_wrong_connection",
            "This authorization belongs to a different connection; nothing was stored.",
        ));
    }
    if row.try_get::<bool, _>("consumed")? {
        return Err(conflict(
            "mcp_oauth_state_replayed",
            "This authorization response was already used; nothing was stored again.",
        ));
    }
    if row.try_get::<bool, _>("expired")? {
        return Err(conflict(
            "mcp_oauth_state_expired",
            "This authorization expired. Start it again.",
        ));
    }
    let attempt: String = row.try_get("id")?;
    let issuer: String = row.try_get("issuer")?;
    // Consume the state before anything else can use it, even when the rest fails.
    sqlx::query("UPDATE mcp_oauth_attempts SET consumed_at=now() WHERE id=$1::text::uuid")
        .bind(&attempt)
        .execute(&mut *ctx.tx)
        .await?;
    let t = target(app, &mut ctx.tx, &key, false).await?;
    ctx.tx.commit().await?;
    let wrong_issuer = match &input.iss {
        Some(iss) => *iss != issuer,
        None => row.try_get::<bool, _>("issuer_in_response")?,
    };
    if wrong_issuer {
        set_outcome(app, &ctx.user, &ctx.tenant, &attempt, "denied").await?;
        return Err(conflict(
            "mcp_oauth_wrong_issuer",
            "The authorization response came from a different issuer than the one this authorization was started with; nothing was stored.",
        ));
    }
    if let Some(error) = &input.error {
        set_outcome(app, &ctx.user, &ctx.tenant, &attempt, "denied").await?;
        let code = error_code(&json!({"error":error})).unwrap_or_else(|| "error".into());
        return Err(conflict(
            "mcp_oauth_denied",
            format!("The authorization server did not authorize this connection ({code})."),
        ));
    }
    let code = input.code.ok_or(Problem::Internal)?;
    let form = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("grant_type", "authorization_code")
        .append_pair("code", &code)
        .append_pair("redirect_uri", row.try_get("redirect_uri")?)
        .append_pair("client_id", row.try_get("client_id")?)
        .append_pair("code_verifier", row.try_get("code_verifier")?)
        .append_pair("resource", row.try_get("resource")?)
        .finish();
    let exchanged = send(
        app,
        t.policy,
        "POST",
        row.try_get("token_endpoint")?,
        Some(form),
    )
    .await;
    let token = match exchanged {
        Ok((200, body))
            if body["access_token"]
                .as_str()
                .is_some_and(|s| (1..=16384).contains(&s.len()))
                && body["token_type"]
                    .as_str()
                    .is_some_and(|s| s.eq_ignore_ascii_case("bearer")) =>
        {
            body
        }
        other => {
            set_outcome(app, &ctx.user, &ctx.tenant, &attempt, "exchange_failed").await?;
            let why = match other {
                Ok((status, body)) => match error_code(&body) {
                    Some(c) => format!("the token endpoint answered HTTP {status} ({c})"),
                    None => {
                        format!("the token endpoint answered HTTP {status} without a bearer token")
                    }
                },
                Err(e) => format!("the token endpoint was {}", failure_text(&e)),
            };
            return Err(conflict(
                "mcp_oauth_exchange_failed",
                format!(
                    "The authorization code could not be exchanged: {why}. Nothing was stored."
                ),
            ));
        }
    };
    let access = token["access_token"].as_str().ok_or(Problem::Internal)?;
    let refresh = token["refresh_token"]
        .as_str()
        .filter(|s| (1..=16384).contains(&s.len()));
    let expires_in = token["expires_in"]
        .as_i64()
        .filter(|n| (1..=31_536_000).contains(n));
    let granted_scope = token["scope"]
        .as_str()
        .filter(|s| s.len() <= 500 && !s.chars().any(char::is_control))
        .map(str::to_owned);
    let mut tx = user_tx(app, &ctx.user).await?;
    sqlx::query("SELECT set_config('app.tenant_id',$1,true)")
        .bind(&ctx.tenant)
        .execute(&mut *tx)
        .await?;
    // The connection may have been revoked while the code was exchanged.
    let t = target(app, &mut tx, &key, true).await?;
    let access_name = secret_name(&key, false);
    let refresh_name = secret_name(&key, true);
    seal(
        app,
        &mut tx,
        &ctx.tenant,
        &t.company,
        &access_name,
        access,
        &ctx.user,
    )
    .await?;
    match refresh {
        Some(r) => {
            seal(
                app,
                &mut tx,
                &ctx.tenant,
                &t.company,
                &refresh_name,
                r,
                &ctx.user,
            )
            .await?
        }
        None => revoke_secret(&mut tx, &t.company, &refresh_name, &ctx.user).await?,
    }
    sqlx::query(
        "UPDATE mcp_oauth_grants SET status='replaced',ended_at=now(),ended_by=$2::text::uuid
         WHERE connection_id=$1::text::uuid AND status='active'",
    )
    .bind(&key)
    .bind(&ctx.user)
    .execute(&mut *tx)
    .await?;
    let grant = sqlx::query(concat!("INSERT INTO mcp_oauth_grants (tenant_id,company_id,connection_id,attempt_id,issuer,client_id,
           revocation_endpoint,access_secret,refresh_secret,scope,access_expires_at,granted_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8,$9,$10,
           now()+make_interval(secs=>$11::double precision),$12::text::uuid)
         RETURNING to_char(granted_at AT TIME ZONE 'UTC',", iso!(), ") AS granted,
           to_char(access_expires_at AT TIME ZONE 'UTC',", iso!(), ") AS expires"))
    .bind(&ctx.tenant)
    .bind(&t.company)
    .bind(&key)
    .bind(&attempt)
    .bind(&issuer)
    .bind(row.try_get::<&str, _>("client_id")?)
    .bind(row.try_get::<Option<&str>, _>("revocation_endpoint")?)
    .bind(&access_name)
    .bind(refresh.map(|_| &refresh_name))
    .bind(&granted_scope)
    .bind(expires_in.map(|n| n as f64))
    .bind(&ctx.user)
    .fetch_one(&mut *tx)
    .await?;
    let reference = format!("vault:{access_name}");
    sqlx::query(
        "UPDATE connections SET credential_ref=$2, status='pending', last_error=NULL
         WHERE id=$1::text::uuid",
    )
    .bind(&key)
    .bind(&reference)
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE mcp_oauth_attempts SET outcome='granted' WHERE id=$1::text::uuid")
        .bind(&attempt)
        .execute(&mut *tx)
        .await?;
    let metadata = json!({"attemptId":attempt,"issuer":issuer,"credentialRef":reference,
                          "scope":granted_scope});
    let mut payload = metadata.clone();
    payload["id"] = json!(key);
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "connection",
        version: 1,
    }
    .record(
        &mut tx,
        "connection.oauth_granted",
        "ConnectionOAuthGranted",
        metadata,
        payload,
    )
    .await?;
    tx.commit().await?;
    Ok(Entity(json!({
        "connectionId": key,
        "attemptId": attempt,
        "reviewId": row.try_get::<Option<&str>, _>("review_id")?,
        "issuer": issuer,
        "credentialRef": reference,
        "scope": granted_scope,
        "hasRefreshToken": refresh.is_some(),
        "grantedAt": grant.try_get::<&str, _>("granted")?,
        "accessExpiresAt": grant.try_get::<Option<&str>, _>("expires")?,
    }))
    .into_response())
}

pub(super) fn receipt_json(r: &PgRow) -> Result<Value, Problem> {
    Ok(json!({
        "id": r.try_get::<&str, _>("id")?,
        "connectionId": r.try_get::<&str, _>("connection_id")?,
        "requestedAt": r.try_get::<&str, _>("requested")?,
        "localDisposition": r.try_get::<&str, _>("local_disposition")?,
        "providerDisposition": r.try_get::<&str, _>("provider_disposition")?,
        "attempts": r.try_get::<i32, _>("attempts")?,
        "lastAttemptAt": r.try_get::<Option<&str>, _>("last_attempt")?,
        "lastError": r.try_get::<Option<&str>, _>("last_error")?,
        "completedAt": r.try_get::<Option<&str>, _>("completed")?,
    }))
}

macro_rules! receipt_select {
    () => {
        concat!(
            "SELECT id::text, connection_id::text, grant_id::text, local_disposition, provider_disposition,
           attempts, last_error, cleanup_hint, cleanup_ct, cleanup_key_ct, cleanup_key_version,
           company_id::text,
           to_char(requested_at AT TIME ZONE 'UTC',",
            $crate::resources::mcp_intake::iso!(),
            ") AS requested,
           to_char(last_attempt_at AT TIME ZONE 'UTC',",
            $crate::resources::mcp_intake::iso!(),
            ") AS last_attempt,
           to_char(completed_at AT TIME ZONE 'UTC',",
            $crate::resources::mcp_intake::iso!(),
            ") AS completed
         FROM mcp_oauth_revocations"
        )
    };
}
pub(super) use receipt_select;

/// `GET /v1/connections/{id}/oauth`: the connection's OAuth binding, the caller's latest attempt
/// and the latest revocation receipt. No token material, ever.
pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "integration.manage").await?;
        let key = uuid_param("connectionId", &key)?;
        let provider: String =
            sqlx::query_scalar("SELECT provider FROM connections WHERE id=$1::text::uuid")
                .bind(&key)
                .fetch_optional(&mut *ctx.tx)
                .await?
                .ok_or(Problem::Missing)?;
        if provider != "mcp" {
            return Err(Problem::Missing);
        }
        let grant = sqlx::query(concat!("SELECT status, issuer, client_id, access_secret, refresh_secret IS NOT NULL AS refresh,
               scope, to_char(granted_at AT TIME ZONE 'UTC',", iso!(), ") AS granted,
               to_char(access_expires_at AT TIME ZONE 'UTC',", iso!(), ") AS expires
             FROM mcp_oauth_grants WHERE connection_id=$1::text::uuid
             ORDER BY granted_at DESC LIMIT 1"))
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let attempt = sqlx::query(concat!("SELECT id::text, outcome, consumed_at IS NOT NULL AS consumed, issuer, review_id::text,
               to_char(created_at AT TIME ZONE 'UTC',", iso!(), ") AS created,
               to_char(expires_at AT TIME ZONE 'UTC',", iso!(), ") AS expires
             FROM mcp_oauth_attempts WHERE connection_id=$1::text::uuid AND actor_id=$2::text::uuid
             ORDER BY created_at DESC LIMIT 1"))
        .bind(&key)
        .bind(&ctx.user)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let receipt = sqlx::query(concat!(receipt_select!(), " WHERE connection_id=$1::text::uuid ORDER BY requested_at DESC LIMIT 1"))
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let status = match grant.as_ref().map(|g| g.try_get::<&str, _>("status")).transpose()? {
            Some("active") => "authorized",
            Some("revoked") => "revoked",
            _ => "not_authorized",
        };
        let grant_json = grant
            .as_ref()
            .filter(|_| status == "authorized")
            .map(|g| -> Result<Value, Problem> {
                Ok(json!({
                    "issuer": g.try_get::<&str, _>("issuer")?,
                    "clientId": g.try_get::<&str, _>("client_id")?,
                    "credentialRef": format!("vault:{}", g.try_get::<&str, _>("access_secret")?),
                    "scope": g.try_get::<Option<&str>, _>("scope")?,
                    "hasRefreshToken": g.try_get::<bool, _>("refresh")?,
                    "grantedAt": g.try_get::<&str, _>("granted")?,
                    "accessExpiresAt": g.try_get::<Option<&str>, _>("expires")?,
                }))
            })
            .transpose()?;
        let attempt_json = attempt
            .as_ref()
            .map(|a| -> Result<Value, Problem> {
                Ok(json!({
                    "id": a.try_get::<&str, _>("id")?,
                    "issuer": a.try_get::<&str, _>("issuer")?,
                    "reviewId": a.try_get::<Option<&str>, _>("review_id")?,
                    "outcome": a.try_get::<&str, _>("outcome")?,
                    "consumed": a.try_get::<bool, _>("consumed")?,
                    "createdAt": a.try_get::<&str, _>("created")?,
                    "expiresAt": a.try_get::<&str, _>("expires")?,
                }))
            })
            .transpose()?;
        let body = json!({
            "connectionId": key,
            "status": status,
            "grant": grant_json,
            "lastAttempt": attempt_json,
            "lastRevocation": receipt.as_ref().map(receipt_json).transpose()?,
        });
        ctx.tx.commit().await?;
        Ok(Entity(body).into_response())
    }
    .await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}
