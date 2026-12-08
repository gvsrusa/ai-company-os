//! `POST /webhooks/telegram/{endpoint_id}` (ADR-0232): the provider callback.
//!
//! The endpoint id names the company's bot; the `X-Telegram-Bot-Api-Secret-Token` header must
//! equal the bot's webhook secret from the secret store, and the bot's identity must have been
//! verified. Each update id is processed at most once per bot (the deduplication key commits with
//! the effect), a message older than five minutes is recorded `stale` and ignored, and only a
//! private chat whose sender is that chat counts. Then:
//!
//! - `/start <code>` claims an open challenge of this bot with the verified external user and
//!   chat; the person still confirms in web.
//! - Any other text in a bound chat is evaluated as the bound person: their membership, role,
//!   the project and the binding's commands are checked now. `/status` reads the project as they
//!   may; `/draft` records editable work for the composer and answers with its authenticated
//!   record link. Nothing is approved, launched or charged from a chat.
//!
//! Replies are queued durably, then sent after the commit. The response is 200 for every
//! authenticated update (including duplicates), so the provider does not redeliver it.
use super::{
    DRAFT_MAX, Tx, enqueue, input, same_secret, service_scope, sha256_hex,
    telegram::{self, Command, Message, Update},
    web_base,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId, parsed_uuid},
    resources::{pool, secrets},
};
use axum::{
    extract::{ConnectInfo, Extension, Path, Request, State},
    response::{IntoResponse, Response},
};
use serde_json::json;
use sqlx::Row;
use std::net::SocketAddr;

pub(super) async fn receive(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(endpoint): Path<String>,
    req: Request,
) -> Response {
    accept(&app, peer, &endpoint, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

/// A reply to queue: purpose, text and the record it links to.
struct Reply {
    purpose: &'static str,
    text: String,
    record: Option<String>,
}

struct Outcome {
    disposition: &'static str,
    binding: Option<String>,
    challenge: Option<String>,
    reply: Option<Reply>,
}

impl Outcome {
    fn quiet(disposition: &'static str) -> Self {
        Outcome {
            disposition,
            binding: None,
            challenge: None,
            reply: None,
        }
    }
    fn notice(disposition: &'static str, text: &str) -> Self {
        Outcome {
            reply: Some(Reply {
                purpose: "notice",
                text: text.to_owned(),
                record: None,
            }),
            ..Outcome::quiet(disposition)
        }
    }
}

async fn accept(
    app: &App,
    peer: SocketAddr,
    endpoint: &str,
    req: Request,
) -> Result<Response, Problem> {
    pool::consume(&app.signal_webhook_limit, &format!("telegram:{}", peer.ip()))?;
    let endpoint = parsed_uuid(endpoint)
        .map(|u| u.to_string())
        .ok_or(Problem::WebhookUnauthorized)?;
    let given = req
        .headers()
        .get("x-telegram-bot-api-secret-token")
        .map(|v| v.as_bytes().to_vec())
        .filter(|v| !v.is_empty() && v.len() <= 256)
        .ok_or(Problem::WebhookUnauthorized)?;
    let mut tx = app.db.begin().await?;
    let (tenant, company, bot, secret_ref, status): (String, String, String, String, String) =
        sqlx::query_as(
            "SELECT tenant_id::text, company_id::text, bot_id::text, webhook_secret_ref, status
               FROM auth.telegram_endpoint_target($1::text::uuid)",
        )
        .bind(&endpoint)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(Problem::WebhookUnauthorized)?;
    let mut ctx = service_scope(tx, tenant.clone()).await?;
    let secret = match secrets::credential(
        app,
        &mut ctx,
        &company,
        Some(&secret_ref),
        "the Telegram webhook",
    )
    .await
    {
        Ok(Some(secret)) => secret,
        Ok(None) | Err(Problem::LifecycleConflict(_) | Problem::NotReadyDetail(_)) => {
            return Err(Problem::WebhookUnauthorized);
        }
        Err(e) => return Err(e),
    };
    // An unverified bot has no identity to bind conversations to.
    if !same_secret(secret.as_bytes(), &given) || status != "verified" {
        return Err(Problem::WebhookUnauthorized);
    }
    drop(secret);
    let update = telegram::update(input::object(&req)?)
        .ok_or(Problem::InvalidDetail("The body is not a Telegram update."))?;
    let (update_id, message) = match update {
        Update::Other(id) => (id, None),
        Update::Message(m) => (m.update_id, Some(m)),
    };
    // One delivery of an update at a time; a repeat after it committed changes nothing.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('telegram_update:' || $1 || ':' || $2, 0))")
        .bind(&bot)
        .bind(update_id)
        .execute(&mut *ctx.tx)
        .await?;
    let seen: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM channel_inbound_updates WHERE bot_id=$1::text::uuid AND update_id=$2)",
    )
    .bind(&bot)
    .bind(update_id)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if seen {
        ctx.tx.commit().await?;
        return Ok(Entity(json!({"ok": true, "disposition": "duplicate"})).into_response());
    }
    let outcome = match &message {
        None => Outcome::quiet("ignored"),
        Some(m) => {
            process(
                &mut ctx.tx,
                &ctx.tenant,
                &ctx.user,
                &company,
                &bot,
                m,
            )
            .await?
        }
    };
    sqlx::query(
        "INSERT INTO channel_inbound_updates (tenant_id, company_id, bot_id, update_id, message_id,
            chat_id, external_user_id, binding_id, disposition)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7,$8::text::uuid,$9)",
    )
    .bind(&tenant)
    .bind(&company)
    .bind(&bot)
    .bind(update_id)
    .bind(message.as_ref().map(|m| m.message_id))
    .bind(message.as_ref().map(|m| m.chat_id))
    .bind(message.as_ref().map(|m| m.from_id))
    .bind(&outcome.binding)
    .bind(outcome.disposition)
    .execute(&mut *ctx.tx)
    .await?;
    let queued = match (&outcome.reply, &message) {
        (Some(reply), Some(m)) => {
            enqueue(
                &mut ctx.tx,
                &tenant,
                &company,
                &bot,
                outcome.binding.as_deref(),
                outcome.challenge.as_deref(),
                m.chat_id,
                reply.purpose,
                &reply.text,
                reply.record.as_deref(),
            )
            .await?;
            true
        }
        _ => false,
    };
    ctx.tx.commit().await?;
    if queued {
        super::delivery::drain(app, &tenant, &bot).await;
    }
    Ok(Entity(json!({"ok": true, "disposition": outcome.disposition})).into_response())
}

async fn process(
    tx: &mut Tx,
    tenant: &str,
    service: &str,
    company: &str,
    bot: &str,
    m: &Message,
) -> Result<Outcome, Problem> {
    if !telegram::fresh(m.date, chrono::Utc::now().timestamp()) {
        return Ok(Outcome::quiet("stale"));
    }
    if !m.private || m.chat_id != m.from_id || m.from_bot {
        return Ok(Outcome::quiet("not_private"));
    }
    let Some(text) = m.text.as_deref() else {
        return Ok(Outcome::quiet("ignored"));
    };
    let command = telegram::command(text);
    if let Command::Start(Some(code)) = command {
        return claim(tx, company, bot, m, code).await;
    }
    // The binding is held for share: a disconnect waits for this command, or fences it.
    let binding = sqlx::query(
        "SELECT b.id::text, b.user_id::text, b.project_id::text, b.external_user_id, b.commands
           FROM channel_bindings b
          WHERE b.bot_id=$1::text::uuid AND b.chat_id=$2 AND b.status='active'
          FOR SHARE",
    )
    .bind(bot)
    .bind(m.chat_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(binding) = binding else {
        return Ok(Outcome::notice(
            "unbound",
            "This chat is not connected to AI Company OS. To connect it, start from Integrations › Channels in the web app.",
        ));
    };
    let id: String = binding.try_get("id")?;
    if binding.try_get::<i64, _>("external_user_id")? != m.from_id {
        return Ok(Outcome {
            binding: Some(id),
            ..Outcome::quiet("actor_mismatch")
        });
    }
    let person: String = binding.try_get("user_id")?;
    let project: String = binding.try_get("project_id")?;
    let allowed: Vec<String> = binding.try_get("commands")?;
    // Act as the bound person: what follows is only what they may do now.
    act_as(tx, &person).await?;
    let result = command_as_person(tx, tenant, company, &project, &id, &allowed, m, command).await;
    act_as(tx, service).await?;
    let mut outcome = result?;
    outcome.binding = Some(id);
    Ok(outcome)
}

async fn act_as(tx: &mut Tx, user: &str) -> Result<(), Problem> {
    sqlx::query("SELECT set_config('app.user_id',$1,true)")
        .bind(user)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

fn help(allowed: &[String]) -> String {
    let mut lines = vec!["Commands for this chat:".to_owned()];
    if allowed.iter().any(|c| c == "status") {
        lines.push("/status: where the connected project stands".into());
    }
    if allowed.iter().any(|c| c == "draft") {
        lines.push("/draft <what you want>: prepare a plan request to review in the web app".into());
    }
    if allowed.iter().any(|c| c == "file") {
        lines.push(
            "/file <which file>: ask for a file; it is sent only after review in the web app"
                .into(),
        );
    }
    lines.push("Approvals, launches and spending happen only in AI Company OS.".into());
    lines.join("\n")
}

#[allow(clippy::too_many_arguments)]
async fn command_as_person(
    tx: &mut Tx,
    tenant: &str,
    company: &str,
    project: &str,
    binding: &str,
    allowed: &[String],
    m: &Message,
    command: Command<'_>,
) -> Result<Outcome, Problem> {
    let role: Option<String> = sqlx::query_scalar("SELECT auth.membership_role($1::text::uuid)")
        .bind(tenant)
        .fetch_one(&mut **tx)
        .await?;
    let project_name: Option<String> = match role.as_deref() {
        Some("owner" | "admin" | "member" | "auditor") => {
            sqlx::query_scalar("SELECT name FROM projects WHERE id=$1::text::uuid")
                .bind(project)
                .fetch_optional(&mut **tx)
                .await?
        }
        _ => None,
    };
    let (Some(role), Some(project_name)) = (role, project_name) else {
        return Ok(Outcome::notice(
            "person_ineligible",
            "Your access to this company or project has ended, so this chat can no longer run commands.",
        ));
    };
    let allows = |c: &str| allowed.iter().any(|x| x == c);
    match command {
        Command::Status if allows("status") => {
            let row = sqlx::query(
                "SELECT count(*) FILTER (WHERE state NOT IN ('accepted','cancelled','failed')) AS open,
                        count(*) FILTER (WHERE state='running') AS running,
                        count(*) FILTER (WHERE state='in_review') AS in_review,
                        count(*) FILTER (WHERE state='blocked') AS blocked,
                        count(*) FILTER (WHERE state='accepted') AS accepted
                   FROM tasks WHERE project_id=$1::text::uuid",
            )
            .bind(project)
            .fetch_one(&mut **tx)
            .await?;
            let n = |k: &str| -> Result<i64, Problem> { Ok(row.try_get::<i64, _>(k)?) };
            let path = format!("/t/{tenant}/p/{project}");
            Ok(Outcome {
                reply: Some(Reply {
                    purpose: "status",
                    text: format!(
                        "{project_name}: {} open task(s) ({} running, {} in review, {} blocked), {} accepted.\nOpen the project (sign-in required): {}{path}",
                        n("open")?,
                        n("running")?,
                        n("in_review")?,
                        n("blocked")?,
                        n("accepted")?,
                        web_base()
                    ),
                    record: Some(path),
                }),
                ..Outcome::quiet("status")
            })
        }
        Command::Draft(intent)
            if allows("draft") && aicos_authz::can(&role, "task.write") && !intent.is_empty() =>
        {
            if intent.chars().count() > DRAFT_MAX {
                return Ok(Outcome::notice(
                    "help",
                    &format!("That draft is too long: keep it under {DRAFT_MAX} characters."),
                ));
            }
            let draft: String = sqlx::query_scalar(
                "INSERT INTO channel_drafts (tenant_id, company_id, project_id, binding_id, user_id, intent, source_update_id)
                 VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,auth.current_user_id(),$5,$6)
                 RETURNING id::text",
            )
            .bind(tenant)
            .bind(company)
            .bind(project)
            .bind(binding)
            .bind(intent)
            .bind(m.update_id)
            .fetch_one(&mut **tx)
            .await?;
            let path = format!("/t/{tenant}/c/{company}/integrations/channels/drafts/{draft}");
            Ok(Outcome {
                reply: Some(Reply {
                    purpose: "draft",
                    text: format!(
                        "Draft prepared for {project_name}. Nothing is planned or started until you review it in AI Company OS (sign-in required): {}{path}",
                        web_base()
                    ),
                    record: Some(path),
                }),
                ..Outcome::quiet("draft")
            })
        }
        // Cowork 20b: a file request waits for review in web; nothing is sent from the chat.
        Command::File(note) if allows("file") => {
            let request = super::super::pairing::returns::record(
                tx,
                binding,
                m.update_id,
                m.message_id,
                note,
            )
            .await?;
            let path = format!("/t/{tenant}/c/{company}/integrations/channels/returns/{request}");
            Ok(Outcome {
                reply: Some(Reply {
                    purpose: "file_request",
                    text: format!(
                        "File request received for {project_name}. Nothing is sent until it is reviewed in AI Company OS (sign-in required): {}{path}",
                        web_base()
                    ),
                    record: Some(path),
                }),
                ..Outcome::quiet("file_request")
            })
        }
        Command::Status | Command::Draft(_) | Command::File(_) => {
            let text = if matches!(command, Command::Draft("")) && allows("draft") {
                format!("Say what you want after /draft.\n{}", help(allowed))
            } else {
                format!("That command is not allowed for this chat.\n{}", help(allowed))
            };
            Ok(Outcome::notice("command_not_allowed", &text))
        }
        Command::Start(_) | Command::Help => Ok(Outcome::notice("help", &help(allowed))),
    }
}

async fn claim(
    tx: &mut Tx,
    company: &str,
    bot: &str,
    m: &Message,
    code: &str,
) -> Result<Outcome, Problem> {
    let invalid = Outcome::notice(
        "challenge_invalid",
        "That code is not valid or has expired. Start again from Integrations › Channels in AI Company OS.",
    );
    if code.len() > 64 {
        return Ok(invalid);
    }
    let found: Option<String> = sqlx::query_scalar(
        "SELECT id::text FROM channel_binding_challenges
          WHERE code_hash=$1 AND bot_id=$2::text::uuid AND state='pending' AND expires_at > now()
          FOR UPDATE",
    )
    .bind(sha256_hex(code))
    .bind(bot)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(challenge) = found else {
        return Ok(invalid);
    };
    let taken: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM channel_bindings WHERE bot_id=$1::text::uuid AND status='active'
            AND (chat_id=$2 OR external_user_id=$3))",
    )
    .bind(bot)
    .bind(m.chat_id)
    .bind(m.from_id)
    .fetch_one(&mut **tx)
    .await?;
    if taken {
        return Ok(Outcome::notice(
            "challenge_invalid",
            "This Telegram account is already connected. Disconnect it in AI Company OS before connecting it again.",
        ));
    }
    sqlx::query(
        "UPDATE channel_binding_challenges SET state='claimed', code_hash=NULL, external_user_id=$2,
            chat_id=$3, external_display=$4, claimed_update_id=$5, claimed_at=now()
          WHERE id=$1::text::uuid",
    )
    .bind(&challenge)
    .bind(m.from_id)
    .bind(m.chat_id)
    .bind(&m.display)
    .bind(m.update_id)
    .execute(&mut **tx)
    .await?;
    let name: String = sqlx::query_scalar("SELECT name FROM companies WHERE id=$1::text::uuid")
        .bind(company)
        .fetch_one(&mut **tx)
        .await?;
    Ok(Outcome {
        challenge: Some(challenge),
        reply: Some(Reply {
            purpose: "challenge_reply",
            text: format!(
                "Code accepted for {name}. Return to AI Company OS and confirm this chat to finish connecting it. Nothing is connected until you confirm."
            ),
            record: None,
        }),
        ..Outcome::quiet("challenge_claimed")
    })
}
