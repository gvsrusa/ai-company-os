//! Private worker transport. Pool credentials are checked by the database's pool-scoped functions.
pub(super) mod admin;
mod installations;
use super::{input, uuid_param, valid_dto_uuid};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::{issue, type_name},
};
use aicos_api_core::RateLimiter;
use anyhow::{Result as AnyResult, ensure};
use axum::{
    Router,
    extract::{ConnectInfo, Extension, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use regex::Regex;
use serde_json::{Map, Value, json};
use sqlx::Row;
use std::{
    env,
    net::SocketAddr,
    sync::{LazyLock, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::Instant;

pub struct Access {
    pub(super) enabled: bool,
    pub(super) addresses: Mutex<RateLimiter>,
    pub(super) pools: Mutex<RateLimiter>,
}

impl Access {
    pub fn from_env() -> AnyResult<Self> {
        fn limit(name: &str, default: u32, max: u32) -> AnyResult<Mutex<RateLimiter>> {
            let value = env::var(name).map_or(Ok(default), |s| s.trim().parse())?;
            ensure!((1..=max).contains(&value), "invalid {name}");
            Ok(Mutex::new(RateLimiter::new(value, 60_000)))
        }
        let enabled = match env::var("WORKER_POOLS_ENABLED").as_deref() {
            Ok("true") => true,
            Ok("false") => false,
            Err(_) => matches!(env::var("NODE_ENV").as_deref(), Ok("development" | "test")),
            _ => anyhow::bail!("invalid WORKER_POOLS_ENABLED"),
        };
        Ok(Self {
            enabled,
            addresses: limit("POOL_HEARTBEAT_IP_LIMIT_PER_MIN", 600, 100000)?,
            pools: limit("POOL_HEARTBEAT_LIMIT_PER_MIN", 120, 10000)?,
        })
    }
    fn ensure_enabled(&self) -> Result<(), Problem> {
        if self.enabled {
            return Ok(());
        }
        Err(Problem::ResourceConflict(
            "Private worker pools are disabled on this deployment (WORKER_POOLS_ENABLED is not true).",
        ))
    }

    /// The digest of the bearer credential, and whether it is the pool token (`aicos_pool_`)
    /// rather than an installation credential (`aicos_inst_`, ADR-0195). The database decides
    /// what either may do.
    pub(super) fn credential(&self, h: &HeaderMap) -> Result<(String, bool), Problem> {
        self.ensure_enabled()?;
        let token = h
            .get("authorization")
            .and_then(|h| h.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "))
            .ok_or(Problem::PoolUnauthorized)?;
        let (rest, pool) = match token.strip_prefix("aicos_pool_") {
            Some(rest) => (rest, true),
            None => (
                token
                    .strip_prefix("aicos_inst_")
                    .ok_or(Problem::PoolUnauthorized)?,
                false,
            ),
        };
        if !(rest.len() == 43
            && rest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
        {
            return Err(Problem::PoolUnauthorized);
        }
        Ok((digest(token), pool))
    }
    /// ADR-0219: other installation transports (folder reads) share these limits and checks.
    pub(super) fn machine(
        &self,
        peer: &SocketAddr,
        h: &HeaderMap,
        pool_key: Option<&str>,
    ) -> Result<(String, bool), Problem> {
        consume(&self.addresses, &peer.ip().to_string())?;
        if let Some(key) = pool_key {
            consume(&self.pools, key)?;
        }
        self.credential(h)
    }
}

fn digest(token: &str) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(
            &ring::digest::SHA256,
            token.as_bytes()
        ))
    )
}

pub(super) fn consume(limiter: &Mutex<RateLimiter>, key: &str) -> Result<(), Problem> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Problem::Internal)?
        .as_millis() as i64;
    if !limiter
        .lock()
        .map_err(|_| Problem::Internal)?
        .consume(key, now)
    {
        return Err(Problem::Throttled);
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq)]
enum Poll {
    Heartbeat,
    Lease,
}
#[derive(Clone, Copy, PartialEq)]
enum Report {
    Renew,
    Complete,
    Fail,
}

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/worker-pools",
            axum::routing::get(admin::list).post(admin::create),
        )
        .route("/v1/worker-pools/{pool_id}", axum::routing::get(admin::get))
        .route("/v1/worker-pools/{pool_id}/revoke", post(admin::revoke))
        .route(
            "/v1/worker-pools/{pool_id}/installations",
            axum::routing::get(installations::list),
        )
        .route(
            "/v1/worker-pools/{pool_id}/installations/{installation_id}/revoke",
            post(installations::revoke),
        )
        .route(
            "/v1/worker-pools/{pool_id}/access",
            axum::routing::put(installations::set_access),
        )
        .route(
            "/v1/worker-pools/installations",
            post(installations::enroll),
        )
        .route(
            "/v1/worker-pools/installations/{installation_id}/challenge",
            post(installations::challenge),
        )
        .route(
            "/v1/worker-pools/installations/{installation_id}/credentials",
            post(installations::credentials),
        )
        .route("/v1/worker-pools/jobs/{job_id}/stopped", post(stopped))
        .route(
            "/v1/worker-pools/heartbeat",
            post(poll).layer(Extension(Poll::Heartbeat)),
        )
        .route(
            "/v1/worker-pools/jobs/lease",
            post(poll).layer(Extension(Poll::Lease)),
        )
        .route(
            "/v1/worker-pools/jobs/{job_id}/renew",
            post(report).layer(Extension(Report::Renew)),
        )
        .route(
            "/v1/worker-pools/jobs/{job_id}/result",
            post(report).layer(Extension(Report::Complete)),
        )
        .route(
            "/v1/worker-pools/jobs/{job_id}/fail",
            post(report).layer(Extension(Report::Fail)),
        )
}

/// ADR-0204: the runtime components retired by the operator, in force now.
pub(crate) async fn retired_runtimes(db: &sqlx::PgPool) -> Result<Value, Problem> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT kind, version, reason FROM runtime_retirements WHERE unretired_at IS NULL ORDER BY kind, version",
    )
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(kind, version, reason)| json!({"kind":kind,"version":version,"reason":reason}))
        .collect())
}

fn string<'a>(
    obj: &'a Map<String, Value>,
    field: &str,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    let v = obj.get(field);
    let s = v.and_then(Value::as_str);
    if s.is_none() {
        errors.push(issue(
            field,
            &format!("Invalid input: expected string, received {}", type_name(v)),
        ));
    }
    s
}

fn valid_version(v: &str) -> bool {
    (1..=100).contains(&v.len())
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._@/+-".contains(&b))
}

static RELEASE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^aicos-private-worker/(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$").unwrap()
});
static FEATURES: LazyLock<Vec<(String, [u32; 3])>> = LazyLock::new(|| {
    let items: Map<String, Value> = serde_json::from_str(include_str!(
        "../../../../packages/domain/src/pool-feature-releases.json"
    ))
    .expect("checked-in pool releases");
    items
        .into_iter()
        .map(|(f, v)| {
            let n: Vec<u32> = v
                .as_str()
                .unwrap()
                .split('.')
                .map(|n| n.parse().unwrap())
                .collect();
            (f, n.try_into().expect("three release components"))
        })
        .collect()
});

const BASE_RELEASE: [u32; 3] = [0, 4, 0];

fn release(version: &str) -> Option<([u32; 3], bool)> {
    RELEASE.captures(version).map(|c| {
        (
            [
                c[1].parse::<u32>().unwrap(),
                c[2].parse().unwrap(),
                c[3].parse().unwrap(),
            ],
            c.get(4).is_some(),
        )
    })
}

fn status(release: Option<([u32; 3], bool)>, minimum: [u32; 3]) -> &'static str {
    match release {
        Some((v, _)) if v < minimum => "outdated",
        Some((v, pre)) if v > minimum || !pre => "compatible",
        _ => "unknown",
    }
}

fn capabilities(version: &str) -> (&'static str, Vec<&'static str>) {
    let release = release(version);
    let lacks = FEATURES
        .iter()
        .filter_map(|(f, minimum)| {
            let state = status(release, *minimum);
            (state == "outdated"
                || (state == "unknown"
                    && matches!(
                        f.as_str(),
                        "plan_call" | "publish_only_if_green" | "require_change"
                    )))
            .then_some(f.as_str())
        })
        .collect();
    (status(release, BASE_RELEASE), lacks)
}

pub(super) struct Availability {
    pub required: String,
    pub observed: Vec<String>,
    pub supported: bool,
}

pub(super) async fn feature_availability(
    tx: &mut super::Tx,
    pool_id: &str,
    feature: &str,
) -> Result<Availability, Problem> {
    let minimum = FEATURES
        .iter()
        .find(|(name, _)| name == feature)
        .ok_or(Problem::Internal)?
        .1;
    let versions = admin::observations(tx, &[pool_id.to_owned()])
        .await?
        .remove(pool_id)
        .unwrap_or_default();
    let observed: Vec<_> = versions
        .iter()
        .filter_map(|v| v["version"].as_str().map(str::to_owned))
        .collect();
    let supported = observed
        .iter()
        .any(|v| status(release(v), minimum) == "compatible");
    let [major, minor, patch] = minimum;
    Ok(Availability {
        required: format!("aicos-private-worker/{major}.{minor}.{patch}"),
        observed,
        supported,
    })
}

pub(super) async fn publish_gate(
    tx: &mut super::Tx,
    pool_id: &str,
    agent: &str,
) -> Result<Option<String>, Problem> {
    let Availability {
        required: label,
        observed,
        supported,
    } = feature_availability(tx, pool_id, "publish_only_if_green").await?;
    if supported {
        return Ok(None);
    }
    Ok(Some(if observed.is_empty() {
        format!(
            "Publishing only if the final tests pass needs an online worker of {agent}’s private worker pool ({label} or later), and none has been seen recently."
        )
    } else {
        format!(
            "Publishing only if the final tests pass needs a worker of {agent}’s private worker pool that can withhold a failing publication ({label} or later); running now: {}.",
            observed.join(", ")
        )
    }))
}

async fn poll(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Extension(kind): Extension<Poll>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
) -> Response {
    poll_job(&app, kind, peer, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn poll_job(
    app: &App,
    kind: Poll,
    peer: SocketAddr,
    req: Request,
) -> Result<Response, Problem> {
    consume(&app.pools.addresses, &peer.ip().to_string())?;
    let (digest, _) = app.pools.credential(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let version = string(obj, "version", &mut errors);
    if version.is_some_and(|v| !valid_version(v)) {
        errors.push(issue("version", "letters, digits and . _ @ / + - (1-100)"));
    }
    let wait = if kind == Poll::Lease {
        let wait = input::bounded_integer(obj, "waitSeconds", 20, 0, 20, &mut errors);
        input::check_keys(obj, &["version", "waitSeconds"], &mut errors);
        wait
    } else {
        input::check_keys(obj, &["version", "runtime"], &mut errors);
        0
    };
    // ADR-0204: a worker reports the components it would execute sandboxed jobs on.
    let runtime = obj.get("runtime");
    if let Some(r) = runtime
        && !r.as_object().is_some_and(|o| {
            o.len() == 1
                && o["components"].as_array().is_some_and(|c| {
                    c.len() <= 16
                        && c.iter().all(|x| {
                            x.as_object().is_some_and(|x| {
                                x.len() == 2
                                    && x.get("kind")
                                        .and_then(Value::as_str)
                                        .is_some_and(|k| aicos_sandbox::runtime::KINDS.contains(&k))
                                    && x.get("version").and_then(Value::as_str).is_some_and(|v| {
                                        (1..=300).contains(&v.chars().count())
                                            && !v.chars().any(char::is_control)
                                    })
                            })
                        })
                })
        })
    {
        errors.push(issue(
            "runtime",
            "Expected {components: [{kind, version}]} with at most 16 known components",
        ));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let version = version.ok_or(Problem::Internal)?;
    let (pool, tenant, queue): (String, String, String) = sqlx::query_as(
        "SELECT pool_id::text,tenant_id::text,task_queue FROM auth.worker_pool_heartbeat($1,$2)",
    )
    .bind(&digest)
    .bind(version)
    .fetch_optional(&app.db)
    .await?
    .ok_or(Problem::PoolUnauthorized)?;
    if kind == Poll::Heartbeat {
        consume(&app.pools.pools, &format!("pool-heartbeat:{pool}"))?;
        let mut body =
            json!({"poolId":pool,"tenantId":tenant,"taskQueue":queue,"offlineAfterSeconds":120});
        // Only a worker that reports its components receives the retirements (older workers
        // refuse unknown answer fields).
        if let Some(r) = runtime {
            sqlx::query_scalar::<_, bool>(
                "SELECT auth.worker_pool_runtime_report($1,$2::text::jsonb)",
            )
            .bind(&digest)
            .bind(r["components"].to_string())
            .fetch_one(&app.db)
            .await?;
            body["retiredRuntimes"] = retired_runtimes(&app.db).await?;
        }
        return Ok(Entity(body).into_response());
    }
    consume(&app.pools.pools, &format!("pool-jobs:{pool}"))?;
    let (status, lacks) = capabilities(version);
    let until = Instant::now() + Duration::from_secs(wait as u64);
    let interval = Duration::from_millis(500);
    loop {
        let row = sqlx::query(
            r#"SELECT job_id::text,lease_id::text,kind,input::text,attempt,
            to_char(lease_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires
            FROM auth.worker_pool_lease($1,$2,$3,$4::text[])"#,
        )
        .bind(&digest)
        .bind(version)
        .bind(status)
        .bind(&lacks)
        .fetch_optional(&app.db)
        .await?
        .ok_or(Problem::PoolUnauthorized)?;
        // A deadline trigger can expire the selected job while the UPDATE is acquiring its
        // lease. PostgreSQL then returns a job ID but no usable lease.
        if let (Some(job), Some(lease), Some(kind), Some(input), Some(attempt), Some(expires)) = (
            row.try_get::<Option<&str>, _>("job_id")?,
            row.try_get::<Option<&str>, _>("lease_id")?,
            row.try_get::<Option<&str>, _>("kind")?,
            row.try_get::<Option<&str>, _>("input")?,
            row.try_get::<Option<i32>, _>("attempt")?,
            row.try_get::<Option<&str>, _>("expires")?,
        ) && attempt > 0
        {
            let input: Value = serde_json::from_str(input).map_err(|_| Problem::Internal)?;
            return Ok(Entity(
                json!({"jobId":job,"leaseId":lease,"kind":kind,"input":input,
                "attempt":attempt,"leaseExpiresAt":expires}),
            )
            .into_response());
        }
        if Instant::now() + interval > until {
            return Ok(StatusCode::NO_CONTENT.into_response());
        }
        tokio::time::sleep(interval).await;
    }
}

async fn report(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Extension(kind): Extension<Report>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(job): Path<String>,
    req: Request,
) -> Response {
    report_job(&app, kind, peer, &job, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn report_job(
    app: &App,
    kind: Report,
    peer: SocketAddr,
    job: &str,
    req: Request,
) -> Result<Response, Problem> {
    consume(&app.pools.addresses, &peer.ip().to_string())?;
    let job = uuid_param("jobId", job)?;
    let (digest, _) = app.pools.credential(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let lease = string(obj, "leaseId", &mut errors);
    if lease.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue("leaseId", "Invalid UUID"));
    }
    let (mut result, mut error_type, mut message, mut retryable) = (None, None, None, None);
    let action = match kind {
        Report::Renew => {
            input::check_keys(obj, &["leaseId"], &mut errors);
            "renew"
        }
        Report::Complete => {
            let value = obj.get("result");
            if !value.is_some_and(Value::is_object) {
                errors.push(issue(
                    "result",
                    &format!(
                        "Invalid input: expected record, received {}",
                        type_name(value)
                    ),
                ));
            }
            result = value.map(Value::to_string);
            input::check_keys(obj, &["leaseId", "result"], &mut errors);
            "complete"
        }
        Report::Fail => {
            error_type = obj.get("errorType").and_then(Value::as_str);
            if !matches!(
                error_type,
                Some(
                    "PoolInputInvalid"
                        | "PoolTenantMismatch"
                        | "SecretUnavailable"
                        | "ProviderError"
                        | "RepositoryNotReady"
                        | "PoolJobFailed"
                )
            ) {
                errors.push(issue("errorType",r#"Invalid option: expected one of "PoolInputInvalid"|"PoolTenantMismatch"|"SecretUnavailable"|"ProviderError"|"RepositoryNotReady"|"PoolJobFailed""#));
            }
            message = string(obj, "message", &mut errors);
            if let Some(msg) = message {
                if msg.is_empty() {
                    errors.push(issue(
                        "message",
                        "Too small: expected string to have >=1 characters",
                    ));
                }
                if msg.chars().count() > 1000 {
                    errors.push(issue(
                        "message",
                        "Too big: expected string to have <=1000 characters",
                    ));
                }
            }
            retryable = obj.get("retryable").and_then(Value::as_bool);
            if retryable.is_none() {
                errors.push(issue(
                    "retryable",
                    &format!(
                        "Invalid input: expected boolean, received {}",
                        type_name(obj.get("retryable"))
                    ),
                ));
            }
            input::check_keys(
                obj,
                &["leaseId", "errorType", "message", "retryable"],
                &mut errors,
            );
            "fail"
        }
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let row=sqlx::query(r#"SELECT outcome,to_char(lease_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires
        FROM auth.worker_pool_job_report($1,$2::text::uuid,$3::text::uuid,$4,$5::text::jsonb,$6,$7,$8)"#)
        .bind(&digest).bind(&job).bind(lease).bind(action).bind(result).bind(error_type).bind(message).bind(retryable)
        .fetch_optional(&app.db).await?.ok_or(Problem::PoolUnauthorized)?;
    let outcome = row.try_get::<&str, _>("outcome")?;
    if kind == Report::Renew && matches!(outcome, "lease_lost" | "finished" | "cancelled") {
        // ADR-0196: a refused renewal is a phase of the job (once per attempt). Recording it
        // must not change the answer the worker gets.
        if let Err(e) = sqlx::query(
            "SELECT auth.worker_pool_renewal_refused($1,$2::text::uuid,$3::text::uuid,$4)",
        )
        .bind(&digest)
        .bind(&job)
        .bind(lease)
        .bind(outcome)
        .execute(&app.db)
        .await
        {
            eprintln!("refused pool renewal could not be recorded: {e}");
        }
    }
    match outcome {
        "accepted" if kind == Report::Renew => Ok(Entity(
            json!({"leaseExpiresAt":row.try_get::<Option<&str>,_>("expires")?}),
        )
        .into_response()),
        "accepted" => Ok(StatusCode::NO_CONTENT.into_response()),
        "not_found" => Err(Problem::Missing),
        "cancelled" => Err(Problem::ResourceConflict(
            "The job was cancelled (its run was cancelled or ended).",
        )),
        "finished" => Err(Problem::ResourceConflict(
            "The job was already answered or has expired.",
        )),
        "wrong_installation" => Err(wrong_installation()),
        _ => Err(Problem::ResourceConflict(
            "The lease is no longer held: it expired or the job was leased again.",
        )),
    }
}

/// ADR-0195: a lease answers only to the credential of the installation that took it.
fn wrong_installation() -> Problem {
    Problem::CodedConflict(
        "installation_mismatch",
        "Another installation of the pool holds this lease; only its holder renews, answers or reports it. Nothing changed.".into(),
        None,
    )
}

async fn stopped(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(job): Path<String>,
    req: Request,
) -> Response {
    stop_job(&app, peer, &job, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn stop_job(
    app: &App,
    peer: SocketAddr,
    job: &str,
    req: Request,
) -> Result<Response, Problem> {
    consume(&app.pools.addresses, &peer.ip().to_string())?;
    let job = uuid_param("jobId", job)?;
    let (digest, _) = app.pools.credential(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    let lease = string(obj, "leaseId", &mut errors);
    if lease.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue("leaseId", "Invalid UUID"));
    }
    let reason = obj.get("reason").and_then(Value::as_str);
    if !matches!(reason, Some("lease_expired" | "renewal_refused")) {
        errors.push(issue(
            "reason",
            r#"Invalid option: expected one of "lease_expired"|"renewal_refused""#,
        ));
    }
    let until = match obj.get("confirmedLeaseExpiresAt") {
        Some(Value::Null) => None,
        _ => string(obj, "confirmedLeaseExpiresAt", &mut errors),
    };
    if until.is_some_and(|s| !aicos_stop_reports::valid_report_timestamp(s)) {
        errors.push(issue("confirmedLeaseExpiresAt", "Invalid ISO datetime"));
    }
    let mutations = obj.get("mutations");
    if let Some(list) = mutations.and_then(Value::as_array) {
        for (i, m) in list.iter().enumerate() {
            let path = format!("mutations.{i}");
            let Some(m) = m.as_object() else {
                errors.push(issue(
                    &path,
                    &format!(
                        "Invalid input: expected object, received {}",
                        type_name(Some(m))
                    ),
                ));
                continue;
            };
            if !matches!(
                m.get("method").and_then(Value::as_str),
                Some(
                    "treeWithChanges"
                        | "commitToNewBranch"
                        | "openPullRequest"
                        | "mergePullRequest"
                )
            ) {
                errors.push(issue(&format!("{path}.method"),r#"Invalid option: expected one of "treeWithChanges"|"commitToNewBranch"|"openPullRequest"|"mergePullRequest""#));
            }
            if !m.get("acknowledged").is_some_and(Value::is_boolean) {
                errors.push(issue(
                    &format!("{path}.acknowledged"),
                    &format!(
                        "Invalid input: expected boolean, received {}",
                        type_name(m.get("acknowledged"))
                    ),
                ));
            }
            let mut extra = vec![];
            input::check_keys(m, &["method", "acknowledged"], &mut extra);
            for mut e in extra {
                e["path"] = json!(path);
                errors.push(e);
            }
        }
        if list.len() > 20 {
            errors.push(issue(
                "mutations",
                "Too big: expected array to have <=20 items",
            ));
        }
    } else {
        errors.push(issue(
            "mutations",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(mutations)
            ),
        ));
    }
    let version = if obj.contains_key("version") {
        string(obj, "version", &mut errors)
    } else {
        None
    };
    if let Some(s) = version {
        if s.is_empty() {
            errors.push(issue(
                "version",
                "Too small: expected string to have >=1 characters",
            ));
        }
        if s.chars().count() > 100 {
            errors.push(issue(
                "version",
                "Too big: expected string to have <=100 characters",
            ));
        }
    }
    input::check_keys(
        obj,
        &[
            "leaseId",
            "reason",
            "confirmedLeaseExpiresAt",
            "mutations",
            "version",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let outcome: String = sqlx::query_scalar(
        "SELECT outcome FROM auth.worker_pool_job_stopped(
        $1,$2::text::uuid,$3::text::uuid,$4,$5::text::timestamptz,$6::text::jsonb,$7)",
    )
    .bind(digest)
    .bind(job)
    .bind(lease)
    .bind(reason)
    .bind(until)
    .bind(mutations.map(Value::to_string))
    .bind(version)
    .fetch_optional(&app.db)
    .await?
    .ok_or(Problem::PoolUnauthorized)?;
    match outcome.as_str() {
        "recorded" | "duplicate" => Ok(Entity(json!({"outcome":outcome})).into_response()),
        "not_found" => Err(Problem::Missing),
        "wrong_installation" => Err(wrong_installation()),
        _ => Err(Problem::InvalidDetail("The stop report is invalid.")),
    }
}
