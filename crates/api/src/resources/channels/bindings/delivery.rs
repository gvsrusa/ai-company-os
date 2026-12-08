//! Durable outbound delivery (ADR-0232; Batch 7 provider dispatch).
//!
//! An attempt is claimed (`sending`) in a transaction that holds its binding for share and
//! rechecks it: a disconnected binding, a binding of another account or conversation, or a person
//! without current access fences the attempt instead. Only then does a request leave, and its
//! outcome is recorded once: `delivered` only with the provider's message reference; `rejected`;
//! `unknown` when it may or may not have arrived, or when the provider only accepted it for
//! asynchronous processing (never resent automatically); back to `queued` only for a rate limit
//! (honored for the whole account) or when no connection was made. Finished attempts drop their
//! text; receipts older than 90 days are purged.
//!
//! Dispatch is by the attempt's stored account and its provider: a Telegram account (its bot)
//! keeps the Telegram adapter and the bot's backoff; Slack, Discord, WeCom, Lark and DingTalk use
//! their adapter, which exists only behind the loopback stand-in (nothing here is qualified). A
//! DingTalk attempt that links a record is one logical delivery made of an action card and, only
//! after a definite fallback-eligible refusal of the card, a plain-text fallback carrying the same
//! sign-in link; `attempt_count` and the reason code tell the two apart on the one row.
//!
//! `GET /v1/channel-bindings/{id}/deliveries`: the binding's attempts (no message text).
//! `POST …/channels/telegram/deliveries/retry` and `POST …/channels/{provider}/deliveries/retry`
//! (owners and admins): send what is due now for the company's account of that provider.
use super::super::adapters::{self, Next, Provider, Sent as Outcome, dingtalk, next_step};
use super::{bindings, scope, service_scope, telegram, uuid_param, web_base};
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

/// Send what is due for this account (a Telegram bot is its own account), logging (never
/// raising) failures: callers have already committed what they recorded.
pub(super) async fn drain(app: &App, tenant: &str, account: &str) -> Pass {
    match drain_inner(app, tenant, account).await {
        Ok(pass) => pass,
        Err(e) => {
            eprintln!(
                "delivery pass for account {account} stopped: {}",
                e.description().1
            );
            Pass::default()
        }
    }
}

/// One pass, dispatched by the account's stored provider.
async fn drain_inner(app: &App, tenant: &str, account: &str) -> Result<Pass, Problem> {
    let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
    let provider: Option<String> =
        sqlx::query_scalar("SELECT provider FROM channel_accounts WHERE id=$1::text::uuid")
            .bind(account)
            .fetch_optional(&mut *ctx.tx)
            .await?;
    ctx.tx.commit().await?;
    match provider.as_deref() {
        Some("telegram") => telegram_pass(app, tenant, account).await,
        Some(p) => match Provider::parse(p) {
            Some(p) => provider_pass(app, tenant, account, p).await,
            None => Ok(Pass::default()),
        },
        None => Err(Problem::Missing),
    }
}

/// Fence reason for a queued attempt whose binding no longer stands (held for share by the
/// caller's transaction until it commits): disconnected, another account or conversation than
/// the attempt's, or a person without an active membership. A binding changes only by being
/// disconnected (its revision moves exactly then), so an active binding is still at the revision
/// the attempt was queued for.
async fn binding_fence(
    tx: &mut super::Tx,
    binding: &str,
    account: &str,
    conversation: &str,
) -> Result<Option<&'static str>, Problem> {
    let current: Option<(String, i32, bool, bool)> = sqlx::query_as(
        "SELECT b.status, b.revision,
                b.account_id=$2::text::uuid AND b.conversation_ref_id=$3::text::uuid,
                EXISTS (SELECT 1 FROM memberships m WHERE m.tenant_id=b.tenant_id
                        AND m.user_id=b.user_id AND m.state='active' AND m.role IN ('owner','admin','member','auditor'))
           FROM channel_bindings b WHERE b.id=$1::text::uuid FOR SHARE OF b",
    )
    .bind(binding)
    .bind(account)
    .bind(conversation)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(match current {
        Some((s, _, _, _)) if s != "active" => Some("binding_disconnected"),
        Some((_, _, false, _)) => Some("binding_destination_changed"),
        Some((_, _, _, false)) => Some("person_ineligible"),
        None => Some("binding_disconnected"),
        _ => None,
    })
}

/// The Telegram pass (unchanged behaviour: the bot's adapter, token and backoff).
async fn telegram_pass(app: &App, tenant: &str, bot: &str) -> Result<Pass, Problem> {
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
            "SELECT id::text, binding_id::text, chat_id, body, account_id::text,
                    conversation_ref_id::text FROM channel_outbound_attempts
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
            let account: String = row.try_get("account_id")?;
            let conversation: String = row.try_get("conversation_ref_id")?;
            if let Some(reason) =
                binding_fence(&mut ctx.tx, &binding, &account, &conversation).await?
            {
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

/// Which provider call of one logical delivery an outcome answers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Step {
    /// Plain text (every provider; DingTalk without a linked record).
    Text,
    /// A DingTalk action card linking the record.
    Card,
    /// The plain-text fallback after a definite, fallback-eligible refusal of the card.
    Fallback,
}

/// What the one delivery row records after a provider call.
#[derive(Debug, PartialEq)]
enum Record {
    /// Finished: state, provider message reference (only when delivered), status, reason.
    Finish(&'static str, Option<String>, Option<u16>, &'static str),
    /// Back to the queue after the provider's rate limit (seconds); the whole account waits.
    Backoff(i64),
    /// Back to the queue: no connection was made, so nothing can have arrived.
    Requeue,
}

/// The record of one call's outcome. Acceptance is not delivery and an ambiguous outcome is
/// reconciled, never resent ([`next_step`]).
fn record(sent: Outcome, step: Step) -> Record {
    let reason = |text: &'static str, card: &'static str, fallback: &'static str| match step {
        Step::Text => text,
        Step::Card => card,
        Step::Fallback => fallback,
    };
    match (next_step(&sent), sent) {
        (Next::Backoff(seconds), _) => Record::Backoff(seconds),
        (Next::Retry, _) => Record::Requeue,
        (_, Outcome::Delivered(r)) => Record::Finish(
            "delivered",
            Some(r),
            Some(200),
            reason("", "card_delivered", "card_refused_text_fallback"),
        ),
        (_, Outcome::Accepted(_)) => Record::Finish(
            "unknown",
            None,
            Some(200),
            reason("provider_accepted", "card_accepted", "card_refused_text_accepted"),
        ),
        (_, Outcome::Rejected(status, why)) => Record::Finish(
            "rejected",
            None,
            Some(status),
            reason(why, why, "card_refused_text_rejected"),
        ),
        (_, Outcome::Unknown(status)) => Record::Finish(
            "unknown",
            None,
            status,
            reason(
                "ambiguous_delivery",
                "card_outcome_unknown",
                "card_refused_text_unknown",
            ),
        ),
        // `next_step` maps these to Backoff and Retry above.
        (_, Outcome::RateLimited(s)) => Record::Backoff(s),
        (_, Outcome::Unreached) => Record::Requeue,
    }
}

/// After the card: the plain-text fallback only for a definite, fallback-eligible refusal
/// (never after an accepted, uncertain or credential-refused card).
fn after_card(card: Outcome) -> Option<Record> {
    if dingtalk::card_fallback(&card) {
        None
    } else {
        Some(record(card, Step::Card))
    }
}

/// The fallback text: the message with the same sign-in link (added only if it is not in it).
fn fallback_text(body: &str, link: &str) -> String {
    if body.contains(link) {
        body.to_owned()
    } else {
        format!("{body}\n\nOpen it in AI Company OS (sign-in required): {link}")
    }
}

/// The pass of an adapter provider (Slack, Discord, WeCom, Lark, DingTalk). Its transport exists
/// only behind the loopback stand-in; otherwise attempts stay queued as `adapter_not_qualified`.
async fn provider_pass(
    app: &App,
    tenant: &str,
    account: &str,
    provider: Provider,
) -> Result<Pass, Problem> {
    let mut pass = Pass::default();
    for _ in 0..BATCH {
        let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
        let (company, refs): (String, String) = sqlx::query_as(
            "SELECT company_id::text, credential_refs::text FROM channel_accounts WHERE id=$1::text::uuid",
        )
        .bind(account)
        .fetch_one(&mut *ctx.tx)
        .await?;
        // The provider's rate limit holds the whole account until it passes.
        let backing_off: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM channel_outbound_attempts WHERE account_id=$1::text::uuid
                 AND state='queued' AND reason='rate_limited' AND not_before > now())",
        )
        .bind(account)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if backing_off {
            pass.held = Some("rate_limited");
            break;
        }
        let Some(row) = sqlx::query(
            "SELECT o.id::text, o.binding_id::text, o.conversation_ref_id::text AS conversation_ref,
                    x.external_id AS conversation, o.body, o.record_path
               FROM channel_outbound_attempts o
               JOIN channel_external_ids x ON x.tenant_id=o.tenant_id AND x.id=o.conversation_ref_id
              WHERE o.account_id=$1::text::uuid AND o.state='queued'
                AND (o.not_before IS NULL OR o.not_before <= now())
              ORDER BY o.created_at, o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED",
        )
        .bind(account)
        .fetch_optional(&mut *ctx.tx)
        .await?
        else {
            break;
        };
        let attempt: String = row.try_get("id")?;
        let conversation: String = row.try_get("conversation")?;
        let body: String = row.try_get("body")?;
        let record_path: Option<String> = row.try_get("record_path")?;
        if let Some(binding) = row.try_get::<Option<String>, _>("binding_id")? {
            let conversation_ref: String = row.try_get("conversation_ref")?;
            if let Some(reason) =
                binding_fence(&mut ctx.tx, &binding, account, &conversation_ref).await?
            {
                finish_ref(&mut ctx.tx, &attempt, "fenced", None, None, reason).await?;
                ctx.tx.commit().await?;
                pass.fenced += 1;
                continue;
            }
        }
        let Some(adapter) = adapters::adapter(app, provider) else {
            note(&mut ctx.tx, &attempt, "adapter_not_qualified").await?;
            ctx.tx.commit().await?;
            pass.held = Some("adapter_not_qualified");
            break;
        };
        let refs: Vec<String> = serde_json::from_str(&refs).map_err(|_| Problem::Internal)?;
        let Some(creds) =
            adapters::routes::resolve(app, &mut ctx, &company, provider, &refs).await?
        else {
            note(&mut ctx.tx, &attempt, "credential_unavailable").await?;
            ctx.tx.commit().await?;
            pass.held = Some("credential_unavailable");
            break;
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
        let link = record_path.as_deref().map(|p| format!("{}{p}", web_base()));
        let outcome = match (&link, provider) {
            (Some(link), Provider::Dingtalk) => {
                let card = adapter
                    .send_card(&creds, &conversation, "AI Company OS", &body, link)
                    .await;
                let card_status = match &card {
                    Outcome::Rejected(s, _) => Some(*s),
                    _ => None,
                };
                match after_card(card) {
                    Some(r) => r,
                    None => {
                        // The card was definitely refused: one more call, on the same row.
                        let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
                        sqlx::query(
                            "UPDATE channel_outbound_attempts SET attempt_count=attempt_count+1,
                                provider_status=$2, reason='card_refused'
                              WHERE id=$1::text::uuid AND state='sending'",
                        )
                        .bind(&attempt)
                        .bind(card_status.map(i32::from))
                        .execute(&mut *ctx.tx)
                        .await?;
                        ctx.tx.commit().await?;
                        let text = fallback_text(&body, link);
                        record(
                            adapter.send_text(&creds, &conversation, &text).await,
                            Step::Fallback,
                        )
                    }
                }
            }
            _ => record(
                adapter.send_text(&creds, &conversation, &body).await,
                Step::Text,
            ),
        };
        drop(creds);
        let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
        let stop = match outcome {
            Record::Finish(state, reference, status, reason) => {
                finish_ref(&mut ctx.tx, &attempt, state, reference, status, reason).await?;
                match state {
                    "delivered" => pass.delivered += 1,
                    "rejected" => pass.rejected += 1,
                    _ => pass.unknown += 1,
                }
                false
            }
            Record::Backoff(seconds) => {
                requeue(&mut ctx.tx, &attempt, seconds, Some(429), "rate_limited").await?;
                pass.rate_limited += 1;
                true
            }
            Record::Requeue => {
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
    // Retention: finished receipts are kept 90 days.
    let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
    sqlx::query(
        "DELETE FROM channel_outbound_attempts WHERE account_id=$1::text::uuid AND finished_at < now() - interval '90 days'",
    )
    .bind(account)
    .execute(&mut *ctx.tx)
    .await?;
    ctx.tx.commit().await?;
    Ok(pass)
}

/// Record an adapter provider's outcome: its opaque message reference when delivered.
async fn finish_ref(
    tx: &mut super::Tx,
    attempt: &str,
    state: &str,
    reference: Option<String>,
    status: Option<u16>,
    reason: &str,
) -> Result<(), Problem> {
    sqlx::query(
        "UPDATE channel_outbound_attempts SET state=$2, body=NULL, provider_message_ref=$3,
            provider_status=$4, reason=NULLIF($5,''), finished_at=now()
          WHERE id=$1::text::uuid AND finished_at IS NULL",
    )
    .bind(attempt)
    .bind(state)
    .bind(reference)
    .bind(status.map(i32::from))
    .bind(reason)
    .execute(&mut **tx)
    .await?;
    Ok(())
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

/// `POST /v1/companies/{company_id}/channels/{provider}/deliveries/retry` (owners and admins):
/// one delivery pass for the company's account of an adapter provider (Telegram has its own
/// static route above). Same answer as the Telegram retry.
pub(super) async fn retry_provider(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, provider)): Path<(String, String)>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "integration.manage").await?;
        let company = uuid_param("companyId", &company)?;
        let provider = Provider::parse(&provider).ok_or(Problem::Missing)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let account: String = sqlx::query_scalar(
            "SELECT id::text FROM channel_accounts WHERE company_id=$1::text::uuid AND provider=$2",
        )
        .bind(&company)
        .bind(provider.as_str())
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::MissingDetail(
            "This company has no account of that provider.",
        ))?;
        let tenant = ctx.tenant.clone();
        ctx.tx.commit().await?;
        let pass = provider_pass(&app, &tenant, &account, provider).await?;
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

#[cfg(test)]
mod tests {
    use super::*;

    fn fin(state: &'static str, r: Option<&str>, s: Option<u16>, why: &'static str) -> Record {
        Record::Finish(state, r.map(str::to_owned), s, why)
    }

    #[test]
    fn a_delivered_card_is_one_message_with_its_reference() {
        assert_eq!(
            after_card(Outcome::Delivered("m1".into())),
            Some(fin("delivered", Some("m1"), Some(200), "card_delivered"))
        );
    }

    #[test]
    fn only_a_definite_eligible_refusal_falls_back_to_text() {
        assert_eq!(after_card(Outcome::Rejected(400, "provider_rejected")), None);
        assert_eq!(
            after_card(Outcome::Rejected(403, "recipient_unavailable")),
            None
        );
        assert_eq!(
            record(Outcome::Delivered("m2".into()), Step::Fallback),
            fin("delivered", Some("m2"), Some(200), "card_refused_text_fallback")
        );
        assert_eq!(
            record(Outcome::Accepted("k".into()), Step::Fallback),
            fin("unknown", None, Some(200), "card_refused_text_accepted")
        );
        assert_eq!(
            record(Outcome::Rejected(403, "recipient_unavailable"), Step::Fallback),
            fin("rejected", None, Some(403), "card_refused_text_rejected")
        );
    }

    #[test]
    fn bad_credentials_never_fall_back() {
        assert_eq!(
            after_card(Outcome::Rejected(401, "token_rejected")),
            Some(fin("rejected", None, Some(401), "token_rejected"))
        );
    }

    #[test]
    fn an_accepted_or_uncertain_card_is_reconciled_without_a_second_message() {
        assert_eq!(
            after_card(Outcome::Accepted("pq1".into())),
            Some(fin("unknown", None, Some(200), "card_accepted"))
        );
        assert_eq!(
            after_card(Outcome::Unknown(None)),
            Some(fin("unknown", None, None, "card_outcome_unknown"))
        );
        assert_eq!(
            record(Outcome::Unknown(Some(502)), Step::Text),
            fin("unknown", None, Some(502), "ambiguous_delivery")
        );
        assert_eq!(
            record(Outcome::Accepted("pq".into()), Step::Text),
            fin("unknown", None, Some(200), "provider_accepted")
        );
    }

    #[test]
    fn rate_limits_back_off_and_unreached_requeues() {
        assert_eq!(after_card(Outcome::RateLimited(7)), Some(Record::Backoff(7)));
        assert_eq!(record(Outcome::RateLimited(0), Step::Text), Record::Backoff(1));
        assert_eq!(
            record(Outcome::RateLimited(1_000_000), Step::Fallback),
            Record::Backoff(adapters::BACKOFF_MAX)
        );
        assert_eq!(after_card(Outcome::Unreached), Some(Record::Requeue));
        assert_eq!(record(Outcome::Unreached, Step::Text), Record::Requeue);
    }

    #[test]
    fn plain_text_outcomes_keep_their_reasons() {
        assert_eq!(
            record(Outcome::Delivered("ts1".into()), Step::Text),
            fin("delivered", Some("ts1"), Some(200), "")
        );
        assert_eq!(
            record(Outcome::Rejected(404, "recipient_unavailable"), Step::Text),
            fin("rejected", None, Some(404), "recipient_unavailable")
        );
    }

    #[test]
    fn the_fallback_carries_the_sign_in_link_once() {
        let link = "http://localhost:3000/t/x/p/y";
        assert_eq!(
            fallback_text(&format!("See {link}"), link),
            format!("See {link}")
        );
        assert!(fallback_text("Status ready.", link).ends_with(link));
    }
}
