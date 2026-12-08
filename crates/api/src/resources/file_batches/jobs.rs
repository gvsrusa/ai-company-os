//! The installation transport of file batches: a separate queue from pool jobs and folder reads,
//! so read-only and older workers never lease a publication. Only the root's own installation
//! leases, renews, reports receipts of and answers an attempt (ADR-0195 credential).
use super::*;
use axum::{
    extract::{ConnectInfo, Path, Request, State},
    response::{IntoResponse, Response},
};
use std::{net::SocketAddr, time::Duration};

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Action {
    Renew,
    Receipt,
    Complete,
    Fail,
}

pub(super) async fn lease(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(installation): Path<String>,
    req: Request,
) -> Response {
    respond(&id, lease_attempt(&app, peer, &installation, req).await)
}

async fn lease_attempt(
    app: &App,
    peer: SocketAddr,
    installation: &str,
    req: Request,
) -> Result<Response, Problem> {
    let installation = uuid_param("installationId", installation)?;
    let (digest, shared) = app.pools.machine(
        &peer,
        req.headers(),
        Some(&format!("file-batches:{installation}")),
    )?;
    if shared {
        return Err(installation_required());
    }
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let wait = input::bounded_integer(obj, "waitSeconds", 20, 0, 20, &mut errors);
    input::check_keys(obj, &["waitSeconds"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let until = tokio::time::Instant::now() + Duration::from_secs(wait as u64);
    let interval = Duration::from_millis(500);
    loop {
        let row = sqlx::query(concat!(
            "SELECT outcome, attempt_id::text, lease_id::text, kind, input::text, attempt, ",
            iso!("lease_expires_at"),
            " AS expires FROM auth.file_batch_lease($1,$2::text::uuid)"
        ))
        .bind(&digest)
        .bind(&installation)
        .fetch_optional(&app.db)
        .await?
        .ok_or(Problem::PoolUnauthorized)?;
        match row.try_get::<&str, _>("outcome")? {
            "leased" => {
                let input: Value =
                    serde_json::from_str(row.try_get("input")?).map_err(|_| Problem::Internal)?;
                return Ok(Entity(json!({
                    "attemptId": row.try_get::<&str,_>("attempt_id")?,
                    "leaseId": row.try_get::<&str,_>("lease_id")?,
                    "kind": row.try_get::<&str,_>("kind")?,
                    "input": input,
                    "attempt": row.try_get::<i32,_>("attempt")?,
                    "leaseExpiresAt": row.try_get::<&str,_>("expires")?,
                }))
                .into_response());
            }
            "installation_required" => return Err(installation_required()),
            "wrong_installation" => return Err(wrong_installation()),
            _ => {}
        }
        if tokio::time::Instant::now() + interval > until {
            return Ok(StatusCode::NO_CONTENT.into_response());
        }
        tokio::time::sleep(interval).await;
    }
}

pub(super) async fn report(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Extension(action): Extension<Action>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path((installation, attempt)): Path<(String, String)>,
    req: Request,
) -> Response {
    respond(
        &id,
        report_attempt(&app, action, peer, &installation, &attempt, req).await,
    )
}

async fn report_attempt(
    app: &App,
    action: Action,
    peer: SocketAddr,
    installation: &str,
    attempt: &str,
    req: Request,
) -> Result<Response, Problem> {
    let installation = uuid_param("installationId", installation)?;
    let attempt = uuid_param("attemptId", attempt)?;
    let (digest, shared) = app.pools.machine(&peer, req.headers(), None)?;
    if shared {
        return Err(installation_required());
    }
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let lease = uuid_field(obj, "leaseId", &mut errors);
    let (mut payload, mut reason) = (None, None);
    let name = match action {
        Action::Renew => {
            input::check_keys(obj, &["leaseId"], &mut errors);
            "renew"
        }
        Action::Receipt => {
            match obj.get("receipt").and_then(Value::as_object) {
                Some(r) => payload = Some(Value::Object(r.clone()).to_string()),
                None => errors.push(issue(
                    "receipt",
                    &format!(
                        "Invalid input: expected record, received {}",
                        type_name(obj.get("receipt"))
                    ),
                )),
            }
            input::check_keys(obj, &["leaseId", "receipt"], &mut errors);
            "receipt"
        }
        Action::Complete => {
            match obj.get("result").and_then(Value::as_object) {
                Some(r) => payload = Some(Value::Object(r.clone()).to_string()),
                None => errors.push(issue(
                    "result",
                    &format!(
                        "Invalid input: expected record, received {}",
                        type_name(obj.get("result"))
                    ),
                )),
            }
            input::check_keys(obj, &["leaseId", "result"], &mut errors);
            "complete"
        }
        Action::Fail => {
            reason = string_field(obj, "reason", &mut errors);
            if reason.is_some_and(|r| !(1..=300).contains(&r.chars().count())) {
                errors.push(issue("reason", "1-300 characters"));
            }
            input::check_keys(obj, &["leaseId", "reason"], &mut errors);
            "fail"
        }
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let row = sqlx::query(concat!(
        "SELECT outcome, ",
        iso!("lease_expires_at"),
        " AS expires, proceed
           FROM auth.file_batch_report($1,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::jsonb,$7)"
    ))
    .bind(&digest)
    .bind(&installation)
    .bind(&attempt)
    .bind(lease)
    .bind(name)
    .bind(payload)
    .bind(reason)
    .fetch_optional(&app.db)
    .await?
    .ok_or(Problem::PoolUnauthorized)?;
    let proceed: bool = row.try_get("proceed")?;
    match row.try_get::<&str, _>("outcome")? {
        "accepted" => Ok(match action {
            Action::Renew => Entity(json!({
                "leaseExpiresAt": row.try_get::<Option<&str>,_>("expires")?,
                "proceed": proceed,
            }))
            .into_response(),
            Action::Receipt => Entity(json!({"proceed": proceed})).into_response(),
            _ => StatusCode::NO_CONTENT.into_response(),
        }),
        "not_found" => Err(Problem::Missing),
        "wrong_installation" => Err(wrong_installation()),
        "installation_required" => Err(installation_required()),
        "finished" => Err(Problem::ResourceConflict(
            "The attempt already ended or has expired.",
        )),
        "revoked" => Err(coded(
            "folder_grant_changed",
            "The grant, folder or installation changed before the staged manifest arrived; it was discarded.",
        )),
        "invalid" => Err(Problem::InvalidDetail(
            "The answer does not describe the attempt: unknown operations, impossible checks or a manifest digest that does not match.",
        )),
        _ => Err(Problem::ResourceConflict(
            "The lease is no longer held: it expired or the attempt was leased again.",
        )),
    }
}
