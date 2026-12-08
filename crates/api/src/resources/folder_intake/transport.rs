//! The installation side: report capabilities, lease a transfer, fetch the bytes a person sent
//! (upload) or deliver the pinned bytes back (download), and complete or fail it. Only the
//! installation's own credential answers its own transfers (ADR-0195 lease discipline).
use super::*;
use axum::{
    body::Body,
    extract::{ConnectInfo, Path, Query, Request, State},
    http::header,
    response::{IntoResponse, Response},
};
use std::{collections::HashMap as Params, net::SocketAddr};

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Action {
    Renew,
    Complete,
    Fail,
}

pub(super) async fn capabilities(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(installation): Path<String>,
    req: Request,
) -> Response {
    let result = async move {
        let installation = uuid_param("installationId", &installation)?;
        let (digest, shared) = app.pools.machine(
            &peer,
            req.headers(),
            Some(&format!("folder-capabilities:{installation}")),
        )?;
        if shared {
            return Err(installation_required());
        }
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let caps: Vec<String> = match obj.get("capabilities").and_then(Value::as_array) {
            Some(a)
                if a.len() <= 16
                    && a.iter().all(|c| {
                        c.as_str()
                            .is_some_and(|s| (1..=40).contains(&s.len()))
                    }) =>
            {
                a.iter()
                    .filter_map(|c| c.as_str().map(str::to_owned))
                    .collect()
            }
            _ => {
                errors.push(issue("capabilities", "At most 16 names of 1-40 characters"));
                vec![]
            }
        };
        input::check_keys(obj, &["capabilities"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let row = sqlx::query(
            "SELECT outcome, capabilities FROM auth.folder_capabilities_report($1,$2::text::uuid,$3)",
        )
        .bind(&digest)
        .bind(&installation)
        .bind(&caps)
        .fetch_optional(&app.db)
        .await?
        .ok_or(Problem::PoolUnauthorized)?;
        match row.try_get::<&str, _>("outcome")? {
            "recorded" => Ok(ok_json(json!({
                "installationId": installation,
                "capabilities": row.try_get::<Vec<String>, _>("capabilities")?,
            }))),
            "installation_required" => Err(installation_required()),
            _ => Err(wrong_installation()),
        }
    }
    .await;
    respond(&id, result)
}

pub(super) async fn lease(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(installation): Path<String>,
    req: Request,
) -> Response {
    let result = async move {
        let installation = uuid_param("installationId", &installation)?;
        let (digest, shared) = app.pools.machine(
            &peer,
            req.headers(),
            Some(&format!("folder-intake:{installation}")),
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
                "SELECT outcome, transfer_id::text, lease_id::text, direction, input::text, attempt, ",
                iso!("lease_expires_at"),
                " AS expires FROM auth.folder_intake_lease($1,$2::text::uuid)"
            ))
            .bind(&digest)
            .bind(&installation)
            .fetch_optional(&app.db)
            .await?
            .ok_or(Problem::PoolUnauthorized)?;
            match row.try_get::<&str, _>("outcome")? {
                "leased" => {
                    let input: Value = serde_json::from_str(row.try_get("input")?)
                        .map_err(|_| Problem::Internal)?;
                    return Ok(ok_json(json!({
                        "transferId": row.try_get::<&str,_>("transfer_id")?,
                        "leaseId": row.try_get::<&str,_>("lease_id")?,
                        "direction": row.try_get::<&str,_>("direction")?,
                        "input": input,
                        "attempt": row.try_get::<i32,_>("attempt")?,
                        "leaseExpiresAt": row.try_get::<&str,_>("expires")?,
                    })));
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
    .await;
    respond(&id, result)
}

/// What the database said about one report.
struct Reported {
    outcome: String,
    expires: Option<String>,
    direction: Option<String>,
    expected: Option<(i64, String)>,
}

#[allow(clippy::too_many_arguments)]
async fn call(
    app: &App,
    digest: &str,
    installation: &str,
    transfer: &str,
    lease: Option<&str>,
    action: &str,
    answer: Option<(i64, &str)>,
    failure: Option<(&str, &str)>,
) -> Result<Reported, Problem> {
    let row = sqlx::query(concat!(
        "SELECT outcome, ",
        iso!("lease_expires_at"),
        " AS expires, direction, expected_bytes, expected_digest
           FROM auth.folder_intake_report($1,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8,$9)"
    ))
    .bind(digest)
    .bind(installation)
    .bind(transfer)
    .bind(lease)
    .bind(action)
    .bind(answer.map(|a| a.0))
    .bind(answer.map(|a| a.1))
    .bind(failure.map(|f| f.0))
    .bind(failure.map(|f| f.1))
    .fetch_optional(&app.db)
    .await?
    .ok_or(Problem::PoolUnauthorized)?;
    let expected = match (
        row.try_get::<Option<i64>, _>("expected_bytes")?,
        row.try_get::<Option<String>, _>("expected_digest")?,
    ) {
        (Some(n), Some(d)) => Some((n, d)),
        _ => None,
    };
    Ok(Reported {
        outcome: row.try_get("outcome")?,
        expires: row.try_get("expires")?,
        direction: row.try_get("direction")?,
        expected,
    })
}

fn refused(outcome: &str) -> Problem {
    match outcome {
        "not_found" => Problem::Missing,
        "wrong_installation" => wrong_installation(),
        "installation_required" => installation_required(),
        "finished" => Problem::ResourceConflict("The transfer already ended or expired."),
        "revoked" => coded(
            "folder_grant_changed",
            "The grant, folder or installation changed after the transfer was requested; the answer was discarded.",
        ),
        "invalid" => Problem::InvalidDetail(
            "The answer does not describe the transfer: a size, digest, outcome or reason is malformed.",
        ),
        _ => Problem::ResourceConflict(
            "The lease is no longer held: it expired or the transfer was leased again.",
        ),
    }
}

fn gone() -> Problem {
    Problem::Refused(
        StatusCode::GONE,
        "folder_intake_bytes_gone",
        "The bytes are no longer in the private relay (it keeps them 5 minutes and forgets them on restart); the person must send the file again.".into(),
    )
}

pub(super) async fn report(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Extension(action): Extension<Action>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path((installation, transfer)): Path<(String, String)>,
    req: Request,
) -> Response {
    let result = async move {
        let installation = uuid_param("installationId", &installation)?;
        let transfer = uuid_param("transferId", &transfer)?;
        let (digest, shared) = app.pools.machine(&peer, req.headers(), None)?;
        if shared {
            return Err(installation_required());
        }
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let lease = uuid_value(obj.get("leaseId"), "leaseId", &mut errors);
        let (mut answer, mut failure) = (None, None);
        match action {
            Action::Renew => input::check_keys(obj, &["leaseId"], &mut errors),
            Action::Complete => {
                let r = obj.get("result").and_then(Value::as_object);
                let size = r.and_then(|r| r.get("sizeBytes")).and_then(Value::as_i64);
                let d = r.and_then(|r| r.get("digest")).and_then(Value::as_str);
                match (r, size, d) {
                    (Some(r), Some(n), Some(d)) if n >= 0 && digest_ok(d) && r.len() == 2 => {
                        answer = Some((n, d.to_owned()));
                    }
                    _ => errors.push(issue("result", "Expected {sizeBytes, digest}")),
                }
                input::check_keys(obj, &["leaseId", "result"], &mut errors);
            }
            Action::Fail => {
                input::choice(
                    "outcome",
                    obj.get("outcome"),
                    &[
                        "refused",
                        "changed",
                        "missing",
                        "unavailable",
                        "unsupported",
                    ],
                    &mut errors,
                );
                let reason = string_field(obj, "reason", &mut errors);
                if reason.is_some_and(|r| !(1..=300).contains(&r.chars().count())) {
                    errors.push(issue("reason", "1-300 characters"));
                }
                failure = obj
                    .get("outcome")
                    .and_then(Value::as_str)
                    .zip(reason)
                    .map(|(o, r)| (o.to_owned(), r.to_owned()));
                input::check_keys(obj, &["leaseId", "outcome", "reason"], &mut errors);
            }
        }
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let lease = lease.ok_or(Problem::Internal)?;
        if action == Action::Complete {
            // A download completes only once its bytes wait in the relay for the asker.
            let held = call(
                &app,
                &digest,
                &installation,
                &transfer,
                Some(&lease),
                "fetch",
                None,
                None,
            )
            .await?;
            if held.outcome != "accepted" {
                return Err(refused(&held.outcome));
            }
            if held.direction.as_deref() == Some("download") && !relay_has(&download_key(&transfer))
            {
                return Err(gone());
            }
        }
        let name = match action {
            Action::Renew => "renew",
            Action::Complete => "complete",
            Action::Fail => "fail",
        };
        let r = call(
            &app,
            &digest,
            &installation,
            &transfer,
            Some(&lease),
            name,
            answer.as_ref().map(|(n, d)| (*n, d.as_str())),
            failure.as_ref().map(|(o, r)| (o.as_str(), r.as_str())),
        )
        .await?;
        if r.outcome != "accepted" {
            return Err(refused(&r.outcome));
        }
        match action {
            Action::Renew => Ok(ok_json(json!({"leaseExpiresAt": r.expires}))),
            _ => {
                // The upload's bytes are pinned on the installation or refused: either way the
                // relay forgets them now.
                if r.direction.as_deref() == Some("upload") {
                    relay_drop(&upload_key(&transfer));
                } else if action == Action::Fail {
                    relay_drop(&download_key(&transfer));
                }
                Ok(StatusCode::NO_CONTENT.into_response())
            }
        }
    }
    .await;
    respond(&id, result)
}

fn lease_query(q: &Params<String, String>) -> Result<String, Problem> {
    q.get("leaseId")
        .and_then(|s| crate::http::parsed_uuid(s))
        .map(|u| u.to_string())
        .ok_or_else(|| {
            Problem::ValidationDetail(
                "leaseId must be a UUID".into(),
                json!([{"path":"leaseId","message":"must be a UUID"}]),
            )
        })
}

/// Upload: the installation fetches the bytes a person sent, while it holds the lease.
pub(super) async fn fetch(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path((installation, transfer)): Path<(String, String)>,
    Query(q): Query<Params<String, String>>,
    headers: HeaderMap,
) -> Response {
    let result = async move {
        let installation = uuid_param("installationId", &installation)?;
        let transfer = uuid_param("transferId", &transfer)?;
        let (digest, shared) = app.pools.machine(&peer, &headers, None)?;
        if shared {
            return Err(installation_required());
        }
        let lease = lease_query(&q)?;
        let r = call(
            &app,
            &digest,
            &installation,
            &transfer,
            Some(&lease),
            "fetch",
            None,
            None,
        )
        .await?;
        if r.outcome != "accepted" {
            return Err(refused(&r.outcome));
        }
        if r.direction.as_deref() != Some("upload") {
            return Err(Problem::ResourceConflict(
                "A download sends bytes to the platform; it has nothing to fetch.",
            ));
        }
        let bytes = relay_get(&upload_key(&transfer)).ok_or_else(gone)?;
        Ok((
            [
                (header::CONTENT_TYPE, "application/octet-stream"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            bytes,
        )
            .into_response())
    }
    .await;
    respond(&id, result)
}

/// Download: the installation sends its pinned copy, checked against the pin before the relay
/// holds it for the asker.
pub(super) async fn deliver(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path((installation, transfer)): Path<(String, String)>,
    Query(q): Query<Params<String, String>>,
    req: Request<Body>,
) -> Response {
    let result = async move {
        let installation = uuid_param("installationId", &installation)?;
        let transfer = uuid_param("transferId", &transfer)?;
        let (parts, body) = req.into_parts();
        let (digest, shared) = app.pools.machine(&peer, &parts.headers, None)?;
        if shared {
            return Err(installation_required());
        }
        let lease = lease_query(&q)?;
        let r = call(
            &app,
            &digest,
            &installation,
            &transfer,
            Some(&lease),
            "fetch",
            None,
            None,
        )
        .await?;
        if r.outcome != "accepted" {
            return Err(refused(&r.outcome));
        }
        if r.direction.as_deref() != Some("download") {
            return Err(Problem::ResourceConflict(
                "An upload's bytes come from the platform; nothing is accepted for it.",
            ));
        }
        let bytes = body_bytes(body, ITEM_BYTES).await?;
        let (size, expected) = r.expected.ok_or(Problem::Internal)?;
        if bytes.len() as i64 != size || sha(&bytes) != expected {
            return Err(Problem::Refused(
                StatusCode::UNPROCESSABLE_ENTITY,
                "folder_intake_digest_mismatch",
                "The bytes are not the pinned size and digest; nothing was delivered.".into(),
            ));
        }
        if !relay_put(&download_key(&transfer), bytes) {
            return Err(coded(
                "folder_intake_capacity",
                "The private relay is full; try again shortly.",
            ));
        }
        Ok(StatusCode::NO_CONTENT.into_response())
    }
    .await;
    respond(&id, result)
}
