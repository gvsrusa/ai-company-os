//! Keyed delivery of reviewed file returns (ADR-0232 addendum).
//!
//! Each pass claims one queued attempt at a time in a transaction that holds its binding for
//! share and rechecks, immediately before any byte leaves: the binding is active at the pinned
//! revision; the bot is verified at the pinned version and identity; the bound person may still
//! disclose company files and the pinned artifact is still authorized for them with the pinned
//! digest. Otherwise the attempt is fenced. A claimed send records its outcome once: `delivered`
//! only with the provider's message id, `rejected`, or `unknown` (never resent); a 429 or a failed
//! connection returns it to the queue (the 429 backoff holds the whole bot). A send left `sending`
//! by an interrupted process is reconciled to `unknown`: Telegram offers no way to read back what
//! a bot sent, so it is never retried blindly.
//!
//! `POST /v1/companies/{id}/channels/telegram/returns/retry` (owners and admins): one pass.
use super::{act_as, scope, service_scope, source, telegram, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{ensure_company, secrets},
};
use axum::{
    extract::{Extension, Path, Request, State},
    response::{IntoResponse, Response},
};
use serde_json::json;
use sqlx::Row;

/// Most attempts one pass sends.
const BATCH: usize = 10;
/// Seconds after which a claimed send with no recorded outcome is reconciled to `unknown`.
const INTERRUPTED_SECONDS: i32 = 120;

#[derive(Default)]
pub(super) struct Pass {
    delivered: u32,
    rate_limited: u32,
    rejected: u32,
    unknown: u32,
    fenced: u32,
    not_sent: u32,
    held: Option<&'static str>,
}

/// One pass for this bot, logging (never raising) failures: callers already committed.
pub(super) async fn drain(app: &App, tenant: &str, bot: &str) -> Pass {
    match drain_inner(app, tenant, bot).await {
        Ok(pass) => pass,
        Err(e) => {
            eprintln!(
                "telegram file return pass for bot {bot} stopped: {}",
                e.description().1
            );
            Pass::default()
        }
    }
}

async fn drain_inner(app: &App, tenant: &str, bot: &str) -> Result<Pass, Problem> {
    let mut pass = Pass::default();
    let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
    pass.unknown += sqlx::query(
        "UPDATE channel_return_attempts SET state='unknown', reason='interrupted', finished_at=now()
          WHERE bot_id=$1::text::uuid AND state='sending'
            AND claimed_at < now() - make_interval(secs => $2)",
    )
    .bind(bot)
    .bind(f64::from(INTERRUPTED_SECONDS))
    .execute(&mut *ctx.tx)
    .await?
    .rows_affected() as u32;
    ctx.tx.commit().await?;
    for _ in 0..BATCH {
        let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
        let service = ctx.user.clone();
        let b = sqlx::query(
            "SELECT company_id::text, token_ref, status, version, bot_user_id,
                    coalesce(backoff_until > now(), false) AS backing_off
               FROM channel_telegram_bots WHERE id=$1::text::uuid",
        )
        .bind(bot)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if b.try_get::<bool, _>("backing_off")? {
            pass.held = Some("rate_limited");
            break;
        }
        let Some(row) = sqlx::query(
            "SELECT a.id::text AS id, a.chat_id, s.artifact_id::text AS artifact, s.sha256, s.mime,
                    s.file_kind, s.file_name, s.bot_version, s.bot_user_id, s.binding_revision,
                    r.project_id::text AS project, r.user_id::text AS person
               FROM channel_return_attempts a
               JOIN channel_return_selections s ON s.tenant_id=a.tenant_id AND s.id=a.selection_id
               JOIN channel_return_requests r ON r.tenant_id=a.tenant_id AND r.id=a.request_id
              WHERE a.bot_id=$1::text::uuid AND a.state='queued'
                AND (a.not_before IS NULL OR a.not_before <= now())
              ORDER BY a.created_at, a.id LIMIT 1 FOR UPDATE OF a SKIP LOCKED",
        )
        .bind(bot)
        .fetch_optional(&mut *ctx.tx)
        .await?
        else {
            break;
        };
        let attempt: String = row.try_get("id")?;
        let chat: i64 = row.try_get("chat_id")?;
        let company: String = b.try_get("company_id")?;
        // Destination authority: the binding at its pinned revision (held so a disconnect waits).
        let binding: Option<(String, i32)> = sqlx::query_as(
            "SELECT b.status, b.revision FROM channel_bindings b
               JOIN channel_return_attempts a ON a.tenant_id=b.tenant_id AND a.binding_id=b.id
              WHERE a.id=$1::text::uuid FOR SHARE OF b",
        )
        .bind(&attempt)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let mut fence = match binding {
            Some((s, _)) if s != "active" => Some("binding_disconnected"),
            Some((_, rev)) if rev != row.try_get::<i32, _>("binding_revision")? => {
                Some("binding_changed")
            }
            None => Some("binding_disconnected"),
            _ => None,
        };
        if fence.is_none()
            && (b.try_get::<&str, _>("status")? != "verified"
                || b.try_get::<i32, _>("version")? != row.try_get::<i32, _>("bot_version")?
                || b.try_get::<Option<i64>, _>("bot_user_id")?
                    != Some(row.try_get::<i64, _>("bot_user_id")?))
        {
            fence = Some("bot_replaced");
        }
        // Source disclosure, as the bound person, now.
        let mut bytes = None;
        if fence.is_none() {
            let person: String = row.try_get("person")?;
            let project: String = row.try_get("project")?;
            let artifact: String = row.try_get("artifact")?;
            let sha: String = row.try_get("sha256")?;
            act_as(&mut ctx.tx, &person).await?;
            let eligible = source::person_eligible(&mut ctx.tx, tenant).await?;
            let authorized = if eligible {
                source::authorized(&mut ctx.tx, &company, &project, &artifact).await?
            } else {
                None
            };
            bytes = match &authorized {
                Some(s) if s.sha256 == sha => {
                    source::intact_bytes(&mut ctx.tx, &artifact, &sha).await?
                }
                _ => None,
            };
            act_as(&mut ctx.tx, &service).await?;
            if !eligible {
                fence = Some("person_ineligible");
            } else if bytes.is_none() {
                fence = Some("source_revoked");
            }
        }
        if let Some(reason) = fence {
            sqlx::query(
                "UPDATE channel_return_attempts SET state='fenced', reason=$2, finished_at=now()
                  WHERE id=$1::text::uuid AND state='queued'",
            )
            .bind(&attempt)
            .bind(reason)
            .execute(&mut *ctx.tx)
            .await?;
            ctx.tx.commit().await?;
            pass.fenced += 1;
            continue;
        }
        let Some(adapter) = telegram::adapter(app) else {
            note(&mut ctx.tx, &attempt, "adapter_not_qualified").await?;
            ctx.tx.commit().await?;
            pass.held = Some("adapter_not_qualified");
            break;
        };
        let token_ref: String = b.try_get("token_ref")?;
        let token = match secrets::credential(
            app,
            &mut ctx,
            &company,
            Some(&token_ref),
            "the Telegram adapter",
        )
        .await
        {
            Ok(Some(token)) => token,
            Ok(None) | Err(Problem::LifecycleConflict(_) | Problem::NotReadyDetail(_)) => {
                note(&mut ctx.tx, &attempt, "credential_unavailable").await?;
                ctx.tx.commit().await?;
                pass.held = Some("credential_unavailable");
                break;
            }
            Err(e) => return Err(e),
        };
        // Claimed before any byte leaves: from here the outcome is recorded, never guessed.
        sqlx::query(
            "UPDATE channel_return_attempts SET state='sending', attempt_count=attempt_count+1,
                claimed_at=now(), reason=NULL WHERE id=$1::text::uuid AND state='queued'",
        )
        .bind(&attempt)
        .execute(&mut *ctx.tx)
        .await?;
        ctx.tx.commit().await?;
        let bytes = bytes.unwrap_or_default();
        let name: String = row.try_get("file_name")?;
        let mime: String = row.try_get("mime")?;
        let sent = adapter
            .send_file(
                &token,
                chat,
                &telegram::FileSend {
                    image: row.try_get::<&str, _>("file_kind")? == "image",
                    name: &name,
                    mime: &mime,
                    bytes: &bytes,
                    caption: "Sent from AI Company OS after review.",
                },
            )
            .await;
        drop(token);
        let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
        let stop = match sent {
            telegram::Sent::Delivered(m) => {
                finish(&mut ctx.tx, &attempt, "delivered", Some(m), Some(200), "").await?;
                pass.delivered += 1;
                false
            }
            telegram::Sent::Rejected(s, r) => {
                finish(&mut ctx.tx, &attempt, "rejected", None, Some(s), r).await?;
                pass.rejected += 1;
                false
            }
            telegram::Sent::Unknown(s) => {
                finish(
                    &mut ctx.tx,
                    &attempt,
                    "unknown",
                    None,
                    s,
                    "ambiguous_delivery",
                )
                .await?;
                pass.unknown += 1;
                false
            }
            telegram::Sent::RateLimited(seconds) => {
                requeue(&mut ctx.tx, &attempt, seconds, Some(429), "rate_limited").await?;
                sqlx::query(
                    "UPDATE channel_telegram_bots SET backoff_until=now() + make_interval(secs => $2)
                      WHERE id=$1::text::uuid",
                )
                .bind(bot)
                .bind(seconds as f64)
                .execute(&mut *ctx.tx)
                .await?;
                pass.rate_limited += 1;
                true
            }
            telegram::Sent::Unreached => {
                requeue(&mut ctx.tx, &attempt, 30, None, "provider_unreachable").await?;
                pass.not_sent += 1;
                true
            }
        };
        ctx.tx.commit().await?;
        if stop {
            break;
        }
    }
    // Retention: content-free receipts are kept 90 days.
    let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
    for sql in [
        "DELETE FROM channel_return_attempts WHERE bot_id=$1::text::uuid AND finished_at < now() - interval '90 days'",
        "DELETE FROM channel_return_selections s WHERE s.bot_id=$1::text::uuid AND s.created_at < now() - interval '90 days'
            AND NOT EXISTS (SELECT 1 FROM channel_return_attempts a WHERE a.tenant_id=s.tenant_id AND a.selection_id=s.id)",
        "DELETE FROM channel_return_requests r WHERE r.bot_id=$1::text::uuid AND r.state <> 'pending'
            AND r.decided_at < now() - interval '90 days'
            AND NOT EXISTS (SELECT 1 FROM channel_return_selections s WHERE s.tenant_id=r.tenant_id AND s.request_id=r.id)",
        "DELETE FROM channel_provider_tests WHERE bot_id=$1::text::uuid AND observed_at < now() - interval '90 days'",
        "DELETE FROM channel_pairing_decisions WHERE bot_id=$1::text::uuid AND decided_at < now() - interval '90 days'",
    ] {
        sqlx::query(sql).bind(bot).execute(&mut *ctx.tx).await?;
    }
    ctx.tx.commit().await?;
    Ok(pass)
}

async fn finish(
    tx: &mut super::Tx,
    attempt: &str,
    state: &str,
    message: Option<i64>,
    status: Option<u16>,
    reason: &str,
) -> Result<(), Problem> {
    sqlx::query(
        "UPDATE channel_return_attempts SET state=$2, provider_message_id=$3, provider_status=$4,
            reason=NULLIF($5,''), finished_at=now()
          WHERE id=$1::text::uuid AND finished_at IS NULL",
    )
    .bind(attempt)
    .bind(state)
    .bind(message)
    .bind(status.map(i32::from))
    .bind(reason)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn requeue(
    tx: &mut super::Tx,
    attempt: &str,
    seconds: i64,
    status: Option<u16>,
    reason: &str,
) -> Result<(), Problem> {
    sqlx::query(
        "UPDATE channel_return_attempts SET state='queued', not_before=now() + make_interval(secs => $2),
            provider_status=$3, reason=$4 WHERE id=$1::text::uuid AND state='sending'",
    )
    .bind(attempt)
    .bind(seconds as f64)
    .bind(status.map(i32::from))
    .bind(reason)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn note(tx: &mut super::Tx, attempt: &str, reason: &str) -> Result<(), Problem> {
    sqlx::query(
        "UPDATE channel_return_attempts SET reason=$2 WHERE id=$1::text::uuid AND state='queued'",
    )
    .bind(attempt)
    .bind(reason)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn retry(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "integration.manage").await?;
        let company = uuid_param("companyId", &company)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let bot: String = sqlx::query_scalar(
            "SELECT id::text FROM channel_telegram_bots WHERE company_id=$1::text::uuid",
        )
        .bind(&company)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::MissingDetail("This company has no Telegram bot."))?;
        let tenant = ctx.tenant.clone();
        ctx.tx.commit().await?;
        let p = drain_inner(&app, &tenant, &bot).await?;
        Ok::<_, Problem>(
            Entity(json!({
                "delivered": p.delivered, "rateLimited": p.rate_limited, "rejected": p.rejected,
                "unknown": p.unknown, "fenced": p.fenced, "notSent": p.not_sent,
                "heldBecause": p.held,
            }))
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
