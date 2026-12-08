//! Confirmed delivery (ADR-0239).
//!
//! `POST /v1/feedback/reports/{id}/submit` sends the reviewed payload once. It requires an
//! `Idempotency-Key` and the reviewed report revision, payload digest and destination revision;
//! anything that changed since the review (an edit, a new screenshot, another destination
//! revision) is refused as stale and nothing is sent. The attempt is claimed and committed before
//! any byte leaves, and its outcome is recorded once: `delivered` only with the intake's signed
//! acceptance ID, `rejected` when the intake refused it, `not_sent` when no connection was made,
//! and `unknown` otherwise (a timeout, a server error or a bare success). An unknown attempt keeps
//! its bytes and is reconciled by the same key: `POST …/reconcile` asks the intake what it holds,
//! records the acceptance it returns, and resends the same bytes under the same key only when the
//! intake says it never received them. A delivered report keeps only a content-free receipt.
use super::{
    Destination, Report, coded, destination, digest, ensure_draft, expected_revision, input,
    intake, load, payload, report_dto, scope, service_scope, sha256_hex, shot, shot_bytes, stale,
    uuid_param,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::secrets,
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::Value;
use sqlx::Row;
use zeroize::Zeroizing;

/// Most sends one attempt makes (the first and reconciliation resends).
const SEND_LIMIT: i32 = 20;

fn unavailable() -> Problem {
    coded(
        "support_destination_unavailable",
        "The support destination is configured, but delivery to it is not available on this deployment (the support intake is not yet qualified, or its credentials cannot be used). Your report is kept as a draft.",
    )
}

/// The destination's bearer token and acceptance key, read as the tenant's service principal.
async fn credentials(
    app: &App,
    tenant: &str,
    company: &str,
    d: &Destination,
) -> Result<(Zeroizing<String>, Zeroizing<String>), Problem> {
    let mut s = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
    let token = secret(app, &mut s, company, &d.token_ref).await?;
    let key = secret(app, &mut s, company, &d.acceptance_key_ref).await?;
    s.tx.commit().await?;
    Ok((token, key))
}

async fn secret(
    app: &App,
    s: &mut super::super::TenantScope,
    company: &str,
    reference: &str,
) -> Result<Zeroizing<String>, Problem> {
    match secrets::credential(app, s, company, Some(reference), "the support intake").await {
        Ok(Some(v)) => Ok(v),
        Ok(None) | Err(Problem::LifecycleConflict(_) | Problem::NotReadyDetail(_)) => {
            Err(unavailable())
        }
        Err(e) => Err(e),
    }
}

/// Record one send's outcome as the tenant's service principal (the person may have lost access
/// while it ran; the outcome is recorded regardless).
async fn record(
    app: &App,
    tenant: &str,
    attempt: &str,
    report: &str,
    sent: intake::Sent,
) -> Result<(), Problem> {
    let mut s = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
    let tx = &mut s.tx;
    match sent {
        intake::Sent::Accepted(acceptance) => {
            sqlx::query(
                "UPDATE feedback_delivery_attempts SET state='delivered', acceptance_id=$2, payload=NULL,
                    reason=NULL, provider_status=NULL, finished_at=clock_timestamp(), last_checked_at=clock_timestamp()
                  WHERE id=$1::text::uuid AND finished_at IS NULL",
            )
            .bind(attempt)
            .bind(&acceptance)
            .execute(&mut **tx)
            .await?;
            // The report becomes a content-free receipt: its text, contact, diagnostics and
            // screenshot bytes are deleted with the acceptance.
            sqlx::query("DELETE FROM feedback_screenshots WHERE report_id=$1::text::uuid")
                .bind(report)
                .execute(&mut **tx)
                .await?;
            sqlx::query(
                "UPDATE feedback_reports SET status='delivered', description=NULL, contact=NULL,
                    diagnostics='[]'::jsonb, finished_at=clock_timestamp(), updated_at=clock_timestamp()
                  WHERE id=$1::text::uuid AND status='submitted'",
            )
            .bind(report)
            .execute(&mut **tx)
            .await?;
        }
        intake::Sent::Rejected(status) => {
            let reason = match status {
                401 | 403 => "intake_unauthorized",
                413 => "intake_too_large",
                429 => "intake_rate_limited",
                _ => "intake_rejected",
            };
            finish(tx, attempt, "rejected", Some(status), reason).await?;
            reopen(tx, report).await?;
        }
        intake::Sent::Unreached => {
            finish(tx, attempt, "not_sent", None, "destination_unreachable").await?;
            reopen(tx, report).await?;
        }
        intake::Sent::Unknown(status) => {
            let reason = match status {
                Some(200 | 201) => "acceptance_unconfirmed",
                Some(_) => "intake_error",
                None => "no_reply",
            };
            sqlx::query(
                "UPDATE feedback_delivery_attempts SET state='unknown', provider_status=$2, reason=$3,
                    last_checked_at=clock_timestamp()
                  WHERE id=$1::text::uuid AND finished_at IS NULL",
            )
            .bind(attempt)
            .bind(status.map(i32::from))
            .bind(reason)
            .execute(&mut **tx)
            .await?;
        }
    }
    s.tx.commit().await?;
    Ok(())
}

async fn finish(
    tx: &mut super::Tx,
    attempt: &str,
    state: &str,
    status: Option<u16>,
    reason: &str,
) -> Result<(), Problem> {
    sqlx::query(
        "UPDATE feedback_delivery_attempts SET state=$2, provider_status=$3, reason=$4, payload=NULL,
            finished_at=clock_timestamp(), last_checked_at=clock_timestamp()
          WHERE id=$1::text::uuid AND finished_at IS NULL",
    )
    .bind(attempt)
    .bind(state)
    .bind(status.map(i32::from))
    .bind(reason)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Nothing was accepted: the report is a draft again, with its content and review intact.
async fn reopen(tx: &mut super::Tx, report: &str) -> Result<(), Problem> {
    sqlx::query(
        "UPDATE feedback_reports SET status='draft', updated_at=clock_timestamp()
          WHERE id=$1::text::uuid AND status='submitted'",
    )
    .bind(report)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// The report as its person reads it now, in a fresh transaction.
async fn reread(
    app: &App,
    headers: &axum::http::HeaderMap,
    report: &str,
) -> Result<(super::super::TenantScope, Value), Problem> {
    let mut ctx = scope(app, headers, None, "company.read").await?;
    let r = load(&mut ctx.tx, report, false).await?;
    let dto = report_dto(&mut ctx.tx, &r).await?;
    Ok((ctx, dto))
}

pub(super) async fn submit(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(report): Path<String>,
    req: Request,
) -> Response {
    submit_inner(&app, report, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

/// The review the submission names must be the report's current one, for this destination.
fn check_review(
    r: &Report,
    d: &Destination,
    digest_now: &str,
    named_digest: &str,
    named_destination: i32,
) -> Result<(), Problem> {
    let current = r.reviewed.as_ref().is_some_and(|v| {
        v.revision == r.revision
            && v.destination == d.id
            && v.destination_revision == d.revision
            && v.digest == digest_now
    });
    if !current || named_digest != digest_now || named_destination != d.revision {
        return Err(coded(
            "feedback_review_stale",
            "What would be sent, or where, changed since you reviewed it. Review the report again; nothing was sent.",
        ));
    }
    Ok(())
}

async fn submit_inner(app: &App, report: String, req: Request) -> Result<Response, Problem> {
    let headers = req.headers().clone();
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let report = uuid_param("reportId", &report)?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let expected = expected_revision(body, &mut errors);
    let named_digest = body
        .get("payloadDigest")
        .and_then(Value::as_str)
        .filter(|s| {
            s.len() == 71
                && s.starts_with("sha256:")
                && s[7..]
                    .bytes()
                    .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        })
        .map(str::to_owned);
    if named_digest.is_none() {
        errors.push(issue(
            "payloadDigest",
            "Expected the reviewed sha256: payload digest",
        ));
    }
    let named_destination = body
        .get("destinationRevision")
        .and_then(Value::as_i64)
        .filter(|n| (1..=i64::from(i32::MAX)).contains(n));
    if named_destination.is_none() {
        errors.push(issue(
            "destinationRevision",
            "Expected the reviewed destination revision",
        ));
    }
    input::check_keys(
        body,
        &["expectedRevision", "payloadDigest", "destinationRevision"],
        &mut errors,
    );
    let raw_key = req
        .headers()
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    if raw_key.is_none() {
        errors.push(issue(
            "Idempotency-Key",
            "Required: a confirmed send is bound to one Idempotency-Key",
        ));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (named_digest, named_destination, raw_key) = (
        named_digest.unwrap_or_default(),
        named_destination.unwrap_or_default() as i32,
        raw_key.unwrap_or_default(),
    );
    let path = req.uri().path().to_owned();
    let idem = crate::idempotency::PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        &path,
        &Value::Object(body.clone()),
    )?;
    // Credentials are read on their own connection before the key's effect lock is taken: a
    // second same-key request waits on that lock holding a connection, so reading them later
    // could exhaust a small pool until the lock wait times out.
    let early = load(&mut ctx.tx, &report, false).await?;
    let early_creds = match destination(&mut ctx.tx, &early.company).await? {
        Some(d) if early.status == "draft" && intake::adapter(app, &d.url).is_some() => Some((
            d.revision,
            credentials(app, &ctx.tenant, &early.company, &d).await,
        )),
        _ => None,
    };
    // The send happens between two commits: hold the key's effect lock until the result is
    // stored, so one key sends at most once.
    let held = idem
        .hold(
            &app.db,
            "A send with this Idempotency-Key is still in progress. Open the report to see its delivery state.",
        )
        .await?;
    if let Some((code, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((code, Entity(body)).into_response());
    }
    let key_hash = sha256_hex(format!("{}\n{raw_key}", ctx.user).as_bytes());
    // The same key already claimed an attempt (its reply was lost before it was stored): answer
    // with the report as it is; never send again.
    let claimed: Option<String> = sqlx::query_scalar(
        "SELECT report_id::text FROM feedback_delivery_attempts WHERE client_key_hash=$1",
    )
    .bind(&key_hash)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some(claimed) = claimed {
        if claimed != report {
            return Err(Problem::KeyReuse);
        }
        let r = load(&mut ctx.tx, &report, false).await?;
        let dto = report_dto(&mut ctx.tx, &r).await?;
        ctx.tx.commit().await?;
        return Ok(Entity(dto).into_response());
    }
    let r = load(&mut ctx.tx, &report, true).await?;
    ensure_draft(&r)?;
    if r.revision != expected {
        return Err(stale(r.revision));
    }
    let d = destination(&mut ctx.tx, &r.company).await?.ok_or_else(|| {
        coded(
            "support_destination_missing",
            "This company has no support destination yet, so the report cannot be sent. It is kept as a draft; an owner or admin can configure one.",
        )
    })?;
    let meta = shot(&mut ctx.tx, &r.id).await?;
    let bytes = shot_bytes(&mut ctx.tx, &r.id).await?;
    let sent = payload(&r, meta.as_ref().zip(bytes.as_deref()));
    let digest_now = digest(&sent);
    check_review(&r, &d, &digest_now, &named_digest, named_destination)?;
    let adapter = intake::adapter(app, &d.url).ok_or_else(unavailable)?;
    let (token, key) = match early_creds {
        Some((revision, creds)) if revision == d.revision => creds?,
        _ => credentials(app, &ctx.tenant, &r.company, &d).await?,
    };
    // Claimed before any byte leaves: from here the outcome is recorded, never guessed.
    let attempt: String = sqlx::query_scalar(
        "INSERT INTO feedback_delivery_attempts (tenant_id, company_id, report_id, user_id, client_key_hash,
            destination_id, destination_revision, report_revision, payload, payload_digest, boot_id)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,auth.current_user_id(),$4,$5::text::uuid,$6,$7,$8,$9,$10)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&r.company)
    .bind(&r.id)
    .bind(&key_hash)
    .bind(&d.id)
    .bind(d.revision)
    .bind(r.revision)
    .bind(&sent)
    .bind(&digest_now)
    .bind(super::boot_id())
    .fetch_one(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE feedback_reports SET status='submitted', updated_at=clock_timestamp() WHERE id=$1::text::uuid",
    )
    .bind(&r.id)
    .execute(&mut *ctx.tx)
    .await?;
    let tenant = ctx.tenant.clone();
    ctx.tx.commit().await?;
    let outcome = adapter
        .send(
            &intake::Credentials {
                token: &token,
                acceptance_key: key.as_bytes(),
            },
            &attempt,
            &digest_now,
            sent,
        )
        .await;
    drop((token, key));
    record(app, &tenant, &attempt, &report, outcome).await?;
    let (mut ctx, dto) = reread(app, &headers, &report).await?;
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &dto)
        .await?;
    ctx.tx.commit().await?;
    if let Some(held) = held {
        // The result is stored; releasing the lock lets a waiting same-key request replay it.
        let _ = held.commit().await;
    }
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}

pub(super) async fn reconcile(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(report): Path<String>,
    req: Request,
) -> Response {
    reconcile_inner(&app, report, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn reconcile_inner(app: &App, report: String, req: Request) -> Result<Response, Problem> {
    let headers = req.headers().clone();
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let report = uuid_param("reportId", &report)?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let attempt = match body.get("attemptId").and_then(Value::as_str) {
        Some(s) => uuid_param("attemptId", s).map_err(|_| ()).ok(),
        None => None,
    };
    if attempt.is_none() {
        errors.push(issue("attemptId", "Expected the attempt to reconcile"));
    }
    input::check_keys(body, &["attemptId"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let attempt = attempt.unwrap_or_default();
    let r = load(&mut ctx.tx, &report, true).await?;
    let row = sqlx::query(
        "SELECT state, destination_id::text AS destination_id, destination_revision, payload_digest,
                send_count, (state='sending' AND boot_id=$3 AND claimed_at > now() - interval '60 seconds') AS in_flight
           FROM feedback_delivery_attempts WHERE id=$1::text::uuid AND report_id=$2::text::uuid FOR UPDATE",
    )
    .bind(&attempt)
    .bind(&r.id)
    .bind(super::boot_id())
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let state: String = row.try_get("state")?;
    if row.try_get::<bool, _>("in_flight")? {
        return Err(coded(
            "feedback_delivery_in_progress",
            "This send is still in progress. Open the report again shortly to see its outcome.",
        ));
    }
    if !matches!(state.as_str(), "unknown" | "sending") {
        return Err(coded(
            "feedback_nothing_to_reconcile",
            "This attempt's outcome is already known.",
        ));
    }
    let digest_sent: String = row.try_get("payload_digest")?;
    let send_count: i32 = row.try_get("send_count")?;
    let d = destination(&mut ctx.tx, &r.company).await?;
    let same = d.as_ref().is_some_and(|d| {
        Some(d.id.as_str()) == row.try_get::<&str, _>("destination_id").ok()
            && Some(d.revision) == row.try_get::<i32, _>("destination_revision").ok()
    });
    let Some(d) = d.filter(|_| same) else {
        return Err(coded(
            "support_destination_changed",
            "The support destination changed after this report was sent, so it cannot be checked from here. The attempt stays unknown; the destination's operator can reconcile it by its delivery key.",
        ));
    };
    let adapter = intake::adapter(app, &d.url).ok_or_else(unavailable)?;
    let tenant = ctx.tenant.clone();
    let (token, key) = credentials(app, &tenant, &r.company, &d).await?;
    ctx.tx.commit().await?;
    let creds = intake::Credentials {
        token: &token,
        acceptance_key: key.as_bytes(),
    };
    match adapter.lookup(&creds, &attempt, &digest_sent).await {
        intake::Lookup::Accepted(acceptance) => {
            record(
                app,
                &tenant,
                &attempt,
                &report,
                intake::Sent::Accepted(acceptance),
            )
            .await?;
        }
        intake::Lookup::Unknown(status) => {
            record(
                app,
                &tenant,
                &attempt,
                &report,
                intake::Sent::Unknown(status),
            )
            .await?;
        }
        intake::Lookup::NotReceived if send_count >= SEND_LIMIT => {
            record(app, &tenant, &attempt, &report, intake::Sent::Unknown(None)).await?;
        }
        intake::Lookup::NotReceived => {
            // The intake never received it: send the same bytes again under the same key.
            let mut s = service_scope(app.db.begin().await?, tenant.clone()).await?;
            let bytes: Option<Vec<u8>> = sqlx::query_scalar(
                "UPDATE feedback_delivery_attempts SET state='sending', send_count=send_count+1, boot_id=$2,
                    claimed_at=clock_timestamp(), last_checked_at=clock_timestamp(), reason=NULL
                  WHERE id=$1::text::uuid AND state IN ('unknown','sending') AND finished_at IS NULL
                    AND NOT (state='sending' AND boot_id=$2 AND claimed_at > now() - interval '60 seconds')
                  RETURNING payload",
            )
            .bind(&attempt)
            .bind(super::boot_id())
            .fetch_optional(&mut *s.tx)
            .await?
            .flatten();
            s.tx.commit().await?;
            if let Some(bytes) = bytes {
                let outcome = adapter.send(&creds, &attempt, &digest_sent, bytes).await;
                record(app, &tenant, &attempt, &report, outcome).await?;
            }
        }
    }
    drop((token, key));
    let (ctx, dto) = reread(app, &headers, &report).await?;
    ctx.tx.commit().await?;
    Ok(Entity(dto).into_response())
}
