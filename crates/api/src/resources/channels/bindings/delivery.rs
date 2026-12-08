//! Durable outbound delivery (ADR-0232).
//!
//! An attempt is claimed (`sending`) in a transaction that holds its binding for share and
//! rechecks it: a disconnected binding or a person without current access fences the attempt
//! instead. Only then does a request leave, and its outcome is recorded once: `delivered` only
//! with the provider's message id; `rejected`; `unknown` when it may or may not have arrived
//! (never resent automatically); back to `queued` only for a 429 (the provider's backoff is
//! honored for the whole bot) or when no connection was made. Finished attempts drop their text;
//! receipts older than 90 days are purged.
//!
//! `GET /v1/channel-bindings/{id}/deliveries`: the binding's attempts (no message text).
//! `POST …/channels/telegram/deliveries/retry` (owners and admins): send what is due now.
use super::{bindings, scope, service_scope, telegram, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{ensure_company, secrets},
};
use axum::{
    extract::{Extension, Path, Request, State},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

/// Most attempts one drain sends.
const BATCH: usize = 10;
/// Most attempts one listing returns (newest first).
const PAGE: i64 = 50;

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

/// Send what is due for this bot, logging (never raising) failures: callers have already
/// committed what they recorded.
pub(super) async fn drain(app: &App, tenant: &str, bot: &str) -> Pass {
    match drain_inner(app, tenant, bot).await {
        Ok(pass) => pass,
        Err(e) => {
            eprintln!(
                "telegram delivery pass for bot {bot} stopped: {}",
                e.description().1
            );
            Pass::default()
        }
    }
}

async fn drain_inner(app: &App, tenant: &str, bot: &str) -> Result<Pass, Problem> {
    let mut pass = Pass::default();
    for _ in 0..BATCH {
        let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
        let (company, token_ref, backing_off): (String, String, bool) = sqlx::query_as(
            "SELECT company_id::text, token_ref, coalesce(backoff_until > now(), false)
               FROM channel_telegram_bots WHERE id=$1::text::uuid",
        )
        .bind(bot)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if backing_off {
            pass.held = Some("rate_limited");
            break;
        }
        let Some(row) = sqlx::query(
            "SELECT id::text, binding_id::text, chat_id, body FROM channel_outbound_attempts
              WHERE bot_id=$1::text::uuid AND state='queued' AND (not_before IS NULL OR not_before <= now())
              ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED",
        )
        .bind(bot)
        .fetch_optional(&mut *ctx.tx)
        .await?
        else {
            break;
        };
        let attempt: String = row.try_get("id")?;
        let chat: i64 = row.try_get("chat_id")?;
        let body: String = row.try_get("body")?;
        if let Some(binding) = row.try_get::<Option<String>, _>("binding_id")? {
            let current: Option<(String, bool)> = sqlx::query_as(
                "SELECT b.status, EXISTS (SELECT 1 FROM memberships m WHERE m.tenant_id=b.tenant_id
                        AND m.user_id=b.user_id AND m.state='active' AND m.role IN ('owner','admin','member','auditor'))
                   FROM channel_bindings b WHERE b.id=$1::text::uuid FOR SHARE OF b",
            )
            .bind(&binding)
            .fetch_optional(&mut *ctx.tx)
            .await?;
            let fence = match current {
                Some((s, _)) if s != "active" => Some("binding_disconnected"),
                Some((_, false)) => Some("person_ineligible"),
                None => Some("binding_disconnected"),
                _ => None,
            };
            if let Some(reason) = fence {
                finish(&mut ctx.tx, &attempt, "fenced", None, None, reason).await?;
                ctx.tx.commit().await?;
                pass.fenced += 1;
                continue;
            }
        }
        let Some(adapter) = telegram::adapter(app) else {
            note(&mut ctx.tx, &attempt, "adapter_not_qualified").await?;
            ctx.tx.commit().await?;
            pass.held = Some("adapter_not_qualified");
            break;
        };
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
            "UPDATE channel_outbound_attempts SET state='sending', attempt_count=attempt_count+1,
                claimed_at=now(), reason=NULL WHERE id=$1::text::uuid AND state='queued'",
        )
        .bind(&attempt)
        .execute(&mut *ctx.tx)
        .await?;
        ctx.tx.commit().await?;
        let sent = adapter.send(&token, chat, &body).await;
        drop(token);
        let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
        let stop = match sent {
            telegram::Sent::Delivered(message) => {
                finish(&mut ctx.tx, &attempt, "delivered", Some(message), Some(200), "").await?;
                pass.delivered += 1;
                false
            }
            telegram::Sent::Rejected(status, reason) => {
                finish(&mut ctx.tx, &attempt, "rejected", None, Some(status), reason).await?;
                pass.rejected += 1;
                false
            }
            telegram::Sent::Unknown(status) => {
                finish(
                    &mut ctx.tx,
                    &attempt,
                    "unknown",
                    None,
                    status,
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
    // Retention: finished receipts and deduplication keys are kept 90 days.
    let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
    sqlx::query(
        "DELETE FROM channel_outbound_attempts WHERE bot_id=$1::text::uuid AND finished_at < now() - interval '90 days'",
    )
    .bind(bot)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "DELETE FROM channel_inbound_updates WHERE bot_id=$1::text::uuid AND received_at < now() - interval '90 days'",
    )
    .bind(bot)
    .execute(&mut *ctx.tx)
    .await?;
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
        "UPDATE channel_outbound_attempts SET state=$2, body=NULL, provider_message_id=$3,
            provider_status=$4, reason=NULLIF($5,''), finished_at=now()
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
        "UPDATE channel_outbound_attempts SET state='queued', not_before=now() + make_interval(secs => $2),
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

/// Why a queued attempt is still waiting (it stays queued).
async fn note(tx: &mut super::Tx, attempt: &str, reason: &str) -> Result<(), Problem> {
    sqlx::query("UPDATE channel_outbound_attempts SET reason=$2 WHERE id=$1::text::uuid AND state='queued'")
        .bind(attempt)
        .bind(reason)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

impl Pass {
    fn dto(&self) -> Value {
        json!({
            "delivered": self.delivered,
            "rateLimited": self.rate_limited,
            "rejected": self.rejected,
            "unknown": self.unknown,
            "fenced": self.fenced,
            "notSent": self.not_sent,
            "heldBecause": self.held,
        })
    }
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
        let pass = drain_inner(&app, &tenant, &bot).await?;
        Ok::<_, Problem>(Entity(pass.dto()).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

const ATTEMPTS: &str = concat!(
    r#"SELECT id::text, purpose, state, attempt_count, provider_message_id, provider_status, reason,
       in_flight_at_disconnect, record_path, "#,
    iso!("not_before"),
    " AS not_before, ",
    iso!("created_at"),
    " AS created_at, ",
    iso!("finished_at"),
    r#" AS finished_at
  FROM channel_outbound_attempts WHERE binding_id=$1::text::uuid
 ORDER BY created_at DESC, id DESC LIMIT $2"#
);

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(binding): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "company.read").await?;
        let binding = uuid_param("bindingId", &binding)?;
        let dto = bindings(&mut ctx.tx, &ctx.role, None, Some(&binding))
            .await?
            .pop()
            .ok_or(Problem::Missing)?;
        let rows = sqlx::query(ATTEMPTS)
            .bind(&binding)
            .bind(PAGE)
            .fetch_all(&mut *ctx.tx)
            .await?;
        let items = rows
            .iter()
            .map(|r| -> Result<Value, Problem> {
                Ok(json!({
                    "id": r.try_get::<&str,_>("id")?,
                    "purpose": r.try_get::<&str,_>("purpose")?,
                    "state": r.try_get::<&str,_>("state")?,
                    "attemptCount": r.try_get::<i32,_>("attempt_count")?,
                    "providerMessageId": r.try_get::<Option<i64>,_>("provider_message_id")?,
                    "providerStatus": r.try_get::<Option<i32>,_>("provider_status")?,
                    "reason": r.try_get::<Option<&str>,_>("reason")?,
                    "inFlightAtDisconnect": r.try_get::<bool,_>("in_flight_at_disconnect")?,
                    "recordPath": r.try_get::<Option<&str>,_>("record_path")?,
                    "notBefore": r.try_get::<Option<&str>,_>("not_before")?,
                    "createdAt": r.try_get::<&str,_>("created_at")?,
                    "finishedAt": r.try_get::<Option<&str>,_>("finished_at")?,
                }))
            })
            .collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({"binding": dto, "items": items, "limit": PAGE})).into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
