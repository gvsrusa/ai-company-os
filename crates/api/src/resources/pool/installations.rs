//! ADR-0195: each private worker installation enrolls once with the pool token and its own
//! Ed25519 key, then proves possession of that key to obtain short-lived credentials. Owners and
//! admins revoke one installation, and turn off the shared token for jobs once every machine
//! enrolled. The database binds every lease to the installation that took it.
use super::{admin, consume, digest, string};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{Tx, change::Change, input, scope, uuid_param, write},
    tenants::issue,
};
use axum::{
    extract::{ConnectInfo, Extension, Path, Request, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{
    rand::{SecureRandom, SystemRandom},
    signature::{ED25519, UnparsedPublicKey},
};
use serde_json::{Value, json};
use sqlx::Row;
use std::{collections::HashMap, net::SocketAddr};

/// A challenge is answered within a minute; a credential lasts 15 minutes.
const CHALLENGE_SECONDS: i32 = 60;
const CREDENTIAL_SECONDS: i32 = 900;
/// Domain separation of the signed challenge (the worker signs exactly these bytes).
pub(super) fn signed_message(installation: &str, challenge: &str) -> String {
    format!("aicos-installation-credential/v1\n{installation}\n{challenge}")
}

fn random_token() -> Result<String, Problem> {
    let mut random = [0u8; 32];
    SystemRandom::new()
        .fill(&mut random)
        .map_err(|_| Problem::Internal)?;
    Ok(URL_SAFE_NO_PAD.encode(random))
}

fn base64_field(
    obj: &serde_json::Map<String, Value>,
    field: &str,
    bytes: usize,
    errors: &mut Vec<Value>,
) -> Option<(String, Vec<u8>)> {
    let s = string(obj, field, errors)?;
    match URL_SAFE_NO_PAD.decode(s) {
        Ok(v) if v.len() == bytes => Some((s.to_owned(), v)),
        _ => {
            errors.push(issue(
                field,
                &format!("Expected {bytes} bytes, base64url without padding"),
            ));
            None
        }
    }
}

// ------------------------------------------------------------------ machine endpoints

pub(super) async fn enroll(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
) -> Response {
    enroll_installation(&app, peer, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn enroll_installation(
    app: &App,
    peer: SocketAddr,
    req: Request,
) -> Result<Response, Problem> {
    consume(&app.pools.addresses, &peer.ip().to_string())?;
    let token = app.pools.credential(req.headers())?;
    if !token.1 {
        // Only the pool token enrolls; an installation credential never enrolls another key.
        return Err(Problem::PoolUnauthorized);
    }
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let key = base64_field(obj, "publicKey", 32, &mut errors);
    let version = string(obj, "version", &mut errors);
    if version.is_some_and(|v| !super::valid_version(v)) {
        errors.push(issue("version", "letters, digits and . _ @ / + - (1-100)"));
    }
    input::check_keys(obj, &["publicKey", "version"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (_, key) = key.ok_or(Problem::Internal)?;
    let row = sqlx::query(
        "SELECT outcome, installation_id::text AS installation, pool_id::text AS pool, tenant_id::text AS tenant
         FROM auth.worker_installation_enroll($1,$2,$3)",
    )
    .bind(&token.0)
    .bind(key)
    .bind(version.ok_or(Problem::Internal)?)
    .fetch_optional(&app.db)
    .await?
    .ok_or(Problem::PoolUnauthorized)?;
    match row.try_get::<&str, _>("outcome")? {
        "enrolled" => Ok(Entity(json!({
            "installationId": row.try_get::<Option<&str>, _>("installation")?,
            "poolId": row.try_get::<&str, _>("pool")?,
            "tenantId": row.try_get::<&str, _>("tenant")?,
        }))
        .into_response()),
        "enrollment_closed" => Err(Problem::CodedConflict(
            "installation_enrollment_closed",
            "The pool's owner closed enrollment of new installations; nothing was enrolled. An owner or admin can reopen it on the Worker pools page.".into(),
            None,
        )),
        _ => Err(Problem::CodedConflict(
            "installation_key_retired",
            "This installation key was already enrolled and is revoked or belongs to another pool; it cannot enroll again. Generate a new key.".into(),
            None,
        )),
    }
}

pub(super) async fn challenge(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(installation): Path<String>,
) -> Response {
    issue_challenge(&app, peer, &installation)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

const NOT_ACTIVE: &str =
    "The installation is unknown, revoked, or its pool is revoked; it cannot obtain a credential.";

async fn issue_challenge(
    app: &App,
    peer: SocketAddr,
    installation: &str,
) -> Result<Response, Problem> {
    consume(&app.pools.addresses, &peer.ip().to_string())?;
    app.pools.ensure_enabled()?;
    let installation = uuid_param("installationId", installation)?;
    consume(
        &app.pools.pools,
        &format!("installation-challenge:{installation}"),
    )?;
    let challenge = random_token()?;
    let outcome: Option<String> = sqlx::query_scalar(
        "SELECT outcome FROM auth.worker_installation_challenge($1::text::uuid,$2,$3)",
    )
    .bind(&installation)
    .bind(digest(&challenge))
    .bind(CHALLENGE_SECONDS)
    .fetch_optional(&app.db)
    .await?;
    match outcome.as_deref() {
        Some("issued") => Ok(Entity(
            json!({"challenge":challenge,"expiresInSeconds":CHALLENGE_SECONDS}),
        )
        .into_response()),
        Some(_) => Err(Problem::Throttled),
        None => Err(Problem::UnauthorizedDetail(NOT_ACTIVE)),
    }
}

pub(super) async fn credentials(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(installation): Path<String>,
    req: Request,
) -> Response {
    issue_credential(&app, peer, &installation, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn issue_credential(
    app: &App,
    peer: SocketAddr,
    installation: &str,
    req: Request,
) -> Result<Response, Problem> {
    consume(&app.pools.addresses, &peer.ip().to_string())?;
    app.pools.ensure_enabled()?;
    let installation = uuid_param("installationId", installation)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let challenge = base64_field(obj, "challenge", 32, &mut errors);
    let signature = base64_field(obj, "signature", 64, &mut errors);
    input::check_keys(obj, &["challenge", "signature"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (challenge, _) = challenge.ok_or(Problem::Internal)?;
    let (_, signature) = signature.ok_or(Problem::Internal)?;
    let nonce = digest(&challenge);
    let key: Option<Vec<u8>> =
        sqlx::query_scalar("SELECT auth.worker_installation_key($1::text::uuid,$2)")
            .bind(&installation)
            .bind(&nonce)
            .fetch_one(&app.db)
            .await?;
    let key = key.ok_or(Problem::UnauthorizedDetail(
        "The challenge is unknown, used or expired, or the installation is no longer active.",
    ))?;
    UnparsedPublicKey::new(&ED25519, &key)
        .verify(
            signed_message(&installation, &challenge).as_bytes(),
            &signature,
        )
        .map_err(|_| {
            Problem::UnauthorizedDetail(
                "The signature does not verify with the installation's enrolled key.",
            )
        })?;
    let token = format!("aicos_inst_{}", random_token()?);
    let expires: String = sqlx::query_scalar(
        r#"SELECT to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
           FROM auth.worker_installation_issue($1::text::uuid,$2,$3,$4)"#,
    )
    .bind(&installation)
    .bind(&nonce)
    .bind(digest(&token))
    .bind(CREDENTIAL_SECONDS)
    .fetch_optional(&app.db)
    .await?
    .ok_or(Problem::UnauthorizedDetail(NOT_ACTIVE))?;
    Ok(Entity(json!({
        "token": token,
        "expiresAt": expires,
        "expiresInSeconds": CREDENTIAL_SECONDS,
    }))
    .into_response())
}

// ------------------------------------------------------------------ owner endpoints

const INSTALLATIONS: &str = r#"SELECT i.id::text, i.pool_id::text, i.status, i.version,
    encode(sha256(i.public_key),'hex') AS fingerprint, i.enrolled_version, i.last_version,
    coalesce(i.status='active' AND i.last_seen_at>now()-interval '120 seconds',false) AS online,
    to_char(i.last_seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS seen,
    to_char(i.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created,
    to_char(i.revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS revoked,
    to_char((SELECT max(c.expires_at) FROM worker_installation_credentials c
             WHERE c.tenant_id=i.tenant_id AND c.installation_id=i.id AND c.expires_at>now())
            AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS credential,
    i.runtime_inventory::text AS runtime_inventory,
    to_char(i.runtime_inventory_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS inventory_at
    FROM worker_installations i WHERE i.pool_id=$1::text::uuid AND ($2::text IS NULL OR i.id=$2::text::uuid)
    ORDER BY i.created_at, i.id LIMIT 200"#;
const HELD: &str = r#"SELECT installation_id::text AS installation, id::text AS job, attempts,
    to_char(lease_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires
    FROM pool_jobs WHERE pool_id=$1::text::uuid AND status='leased' AND installation_id IS NOT NULL
      AND lease_expires_at>now() AND ($2::text IS NULL OR installation_id=$2::text::uuid)
    ORDER BY lease_expires_at, id"#;
const ATTEMPTS: &str = r#"SELECT job_id::text AS job, attempt, installation_id::text AS installation,
    lease_principal, ended_as,
    to_char(leased_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS leased
    FROM pool_job_attempts WHERE pool_id=$1::text::uuid ORDER BY leased_at DESC, job_id, attempt LIMIT 20"#;

/// ADR-0204: the retirements in force, as (kind, version) pairs.
async fn retired(tx: &mut Tx) -> Result<Vec<(String, String)>, Problem> {
    Ok(
        sqlx::query_as("SELECT kind, version FROM runtime_retirements WHERE unretired_at IS NULL")
            .fetch_all(&mut **tx)
            .await?,
    )
}

/// ADR-0204: what a private host last reported it executes sandboxed jobs on, each component
/// marked when retired; `null` when it never reported (unknown inventory).
fn inventory(components: Option<Value>, at: Option<&str>, retired: &[(String, String)]) -> Value {
    let (Some(Value::Array(list)), Some(at)) = (components, at) else {
        return Value::Null;
    };
    let components: Vec<Value> = list
        .iter()
        .map(|c| {
            let (kind, version) = (
                c["kind"].as_str().unwrap_or_default(),
                c["version"].as_str().unwrap_or_default(),
            );
            json!({
                "kind": kind,
                "version": version,
                "retired": retired.iter().any(|(k, v)| k == kind && v == version),
            })
        })
        .collect();
    json!({"reportedAt": at, "components": components})
}

async fn installations(tx: &mut Tx, pool: &str, one: Option<&str>) -> Result<Vec<Value>, Problem> {
    let retired = retired(tx).await?;
    let mut held: HashMap<String, Vec<Value>> = HashMap::new();
    for r in sqlx::query(HELD)
        .bind(pool)
        .bind(one)
        .fetch_all(&mut **tx)
        .await?
    {
        held.entry(r.try_get("installation")?)
            .or_default()
            .push(json!({
                "jobId": r.try_get::<&str,_>("job")?,
                "attempt": r.try_get::<i32,_>("attempts")?,
                "leaseExpiresAt": r.try_get::<&str,_>("expires")?,
            }));
    }
    sqlx::query(INSTALLATIONS)
        .bind(pool)
        .bind(one)
        .fetch_all(&mut **tx)
        .await?
        .iter()
        .map(|r| {
            let id: &str = r.try_get("id")?;
            let fingerprint: &str = r.try_get("fingerprint")?;
            Ok(json!({
                "id": id,
                "poolId": r.try_get::<&str,_>("pool_id")?,
                "status": r.try_get::<&str,_>("status")?,
                "version": r.try_get::<i32,_>("version")?,
                "keyFingerprint": format!("SHA256:{}", &fingerprint[..16]),
                "enrolledVersion": r.try_get::<&str,_>("enrolled_version")?,
                "lastVersion": r.try_get::<Option<&str>,_>("last_version")?,
                "online": r.try_get::<bool,_>("online")?,
                "lastSeenAt": r.try_get::<Option<&str>,_>("seen")?,
                "credentialExpiresAt": r.try_get::<Option<&str>,_>("credential")?,
                "createdAt": r.try_get::<&str,_>("created")?,
                "revokedAt": r.try_get::<Option<&str>,_>("revoked")?,
                // Leases it still holds: they run out at the time shown (no new renewals), and
                // the job is offered again to another worker of the pool.
                "heldLeases": held.remove(id).unwrap_or_default(),
                "runtimeInventory": inventory(
                    r.try_get::<Option<&str>,_>("runtime_inventory")?.and_then(|s| serde_json::from_str(s).ok()),
                    r.try_get::<Option<&str>,_>("inventory_at")?,
                    &retired,
                ),
            }))
        })
        .collect()
}

/// The pool row's access settings, or Missing when the pool is not visible.
async fn access(tx: &mut Tx, pool: &str, lock: bool) -> Result<sqlx::postgres::PgRow, Problem> {
    let sql = if lock {
        "SELECT status, company_id::text, shared_token_jobs, enrollment_open, access_version FROM worker_pools WHERE id=$1::text::uuid FOR UPDATE"
    } else {
        r#"SELECT status, company_id::text, shared_token_jobs, enrollment_open, access_version,
            runtime_inventory::text AS runtime_inventory,
            to_char(runtime_inventory_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS inventory_at
            FROM worker_pools WHERE id=$1::text::uuid"#
    };
    sqlx::query(sql)
        .bind(pool)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(pool): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let pool = uuid_param("poolId", &pool)?;
        let row = access(&mut ctx.tx, &pool, false).await?;
        let items = installations(&mut ctx.tx, &pool, None).await?;
        let mut recent = Vec::new();
        for r in sqlx::query(ATTEMPTS)
            .bind(&pool)
            .fetch_all(&mut *ctx.tx)
            .await?
        {
            let principal = r.try_get::<Option<&str>, _>("lease_principal")?;
            recent.push(json!({
                "jobId": r.try_get::<&str,_>("job")?,
                "attempt": r.try_get::<i32,_>("attempt")?,
                "leasedAt": r.try_get::<&str,_>("leased")?,
                "endedAs": r.try_get::<Option<&str>,_>("ended_as")?,
                // Leases from before installation identity carry no holder: never inferred.
                "holder": principal.unwrap_or("unavailable"),
                "installationId": r.try_get::<Option<&str>,_>("installation")?,
            }));
        }
        let body = json!({
            "poolId": pool,
            "poolStatus": row.try_get::<&str,_>("status")?,
            "sharedTokenJobs": row.try_get::<bool,_>("shared_token_jobs")?,
            "enrollmentOpen": row.try_get::<bool,_>("enrollment_open")?,
            "accessVersion": row.try_get::<i32,_>("access_version")?,
            "items": items,
            // ADR-0204: what the hosts using the shared pool token last reported (null: never).
            "sharedTokenRuntimeInventory": inventory(
                row.try_get::<Option<&str>,_>("runtime_inventory")?.and_then(|s| serde_json::from_str(s).ok()),
                row.try_get::<Option<&str>,_>("inventory_at")?,
                &retired(&mut ctx.tx).await?,
            ),
            "recentLeases": recent,
            "changePermitted": aicos_authz::can(&ctx.role, "policy.manage"),
        });
        ctx.tx.commit().await?;
        Ok(Entity(body).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

pub(super) async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((pool, installation)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "policy.manage").await?;
        let pool = uuid_param("poolId", &pool)?;
        let installation = uuid_param("installationId", &installation)?;
        let expected = write::expected(&headers)?;
        // Waits for leases in flight (they hold FOR SHARE), so every lease granted before the
        // revocation is listed below and none is granted after it.
        let (status, version, company): (String, i32, String) = sqlx::query_as(
            "SELECT status, version, company_id::text FROM worker_installations
             WHERE id=$1::text::uuid AND pool_id=$2::text::uuid FOR UPDATE",
        )
        .bind(&installation)
        .bind(&pool)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        if i64::from(version) != expected {
            return Err(Problem::PreconditionFailed(
                "Someone changed this installation since you read it; nothing was revoked. Reload to see its current state.",
                Some(version),
            ));
        }
        if status == "revoked" {
            return Err(Problem::ResourceConflict(
                "The installation is already revoked.",
            ));
        }
        let next = version + 1;
        sqlx::query(
            "UPDATE worker_installations SET status='revoked', version=$2, revoked_at=now(), revoked_by=$3::text::uuid
             WHERE id=$1::text::uuid",
        )
        .bind(&installation)
        .bind(next)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &id,
            key: &installation,
            kind: "worker_installation",
            version: next,
        }
        .record(
            &mut ctx.tx,
            "worker_installation.revoked",
            "WorkerInstallationRevoked",
            json!({"poolId":pool}),
            json!({"installationId":installation,"poolId":pool,"companyId":company}),
        )
        .await?;
        let dto = installations(&mut ctx.tx, &pool, Some(&installation))
            .await?
            .pop()
            .ok_or(Problem::Missing)?;
        ctx.tx.commit().await?;
        Ok(([(header::ETAG, format!("\"{next}\""))], Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

fn access_input(req: &Request) -> Result<(bool, bool), Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let mut flags = [None, None];
    for (i, field) in ["sharedTokenJobs", "enrollmentOpen"]
        .into_iter()
        .enumerate()
    {
        flags[i] = obj.get(field).and_then(Value::as_bool);
        if flags[i].is_none() {
            errors.push(issue(field, "Expected boolean"));
        }
    }
    input::check_keys(obj, &["sharedTokenJobs", "enrollmentOpen"], &mut errors);
    match flags {
        [Some(shared), Some(open)] if errors.is_empty() => Ok((shared, open)),
        _ => Err(input::invalid(errors)),
    }
}

pub(super) async fn set_access(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(pool): Path<String>,
    req: Request,
) -> Response {
    let rid = &id;
    let result = async move {
        let mut ctx = scope(&app, req.headers(), None, "policy.manage").await?;
        let pool = uuid_param("poolId", &pool)?;
        let expected = write::expected(req.headers())?;
        let (shared, open) = access_input(&req)?;
        let row = access(&mut ctx.tx, &pool, true).await?;
        let version: i32 = row.try_get("access_version")?;
        if i64::from(version) != expected {
            return Err(Problem::PreconditionFailed(
                "Someone changed this pool's access since you read it; nothing was changed. Reload to see the current settings.",
                Some(version),
            ));
        }
        if row.try_get::<&str, _>("status")? == "revoked" {
            return Err(Problem::ResourceConflict("The worker pool is revoked."));
        }
        let company: String = row.try_get("company_id")?;
        let mut next = version;
        if (shared, open)
            != (
                row.try_get::<bool, _>("shared_token_jobs")?,
                row.try_get::<bool, _>("enrollment_open")?,
            )
        {
            next = version + 1;
            sqlx::query(
                "UPDATE worker_pools SET shared_token_jobs=$2, enrollment_open=$3, access_version=$4 WHERE id=$1::text::uuid",
            )
            .bind(&pool)
            .bind(shared)
            .bind(open)
            .bind(next)
            .execute(&mut *ctx.tx)
            .await?;
            Change {
                tenant: &ctx.tenant,
                user: &ctx.user,
                id: rid,
                key: &pool,
                kind: "worker_pool",
                version: next,
            }
            .record(
                &mut ctx.tx,
                "worker_pool.access_changed",
                "WorkerPoolAccessChanged",
                json!({"sharedTokenJobs":shared,"enrollmentOpen":open,"accessVersion":next}),
                json!({"poolId":pool,"companyId":company,"sharedTokenJobs":shared,"enrollmentOpen":open}),
            )
            .await?;
        }
        let dto = admin::one(&mut ctx.tx, &pool, false).await?;
        ctx.tx.commit().await?;
        Ok(([(header::ETAG, format!("\"{next}\""))], Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
