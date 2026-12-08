//! Chat binding challenges (ADR-0232; slice 21 follow-up, ADR-0241 amendment).
//!
//! `POST …/channels/telegram/challenges` (owner, admin or member): start a one-use challenge for a
//! project and command scope; the code is returned once and only its hash is kept. Starting
//! another supersedes the caller's open one. `GET /v1/channel-challenges/{id}`: the caller's own
//! challenge, with the identity that claimed it (another provider's challenge reads as its
//! pairing review). `POST …/confirm`: the same person confirms exactly what they reviewed before
//! it expires: Telegram's claimed user and chat, or another provider's account, version, opaque
//! actor and conversation references, project, commands and expiry. This creates the binding.
//! The pairing queue's approve shares [`bind_reviewed`], so both entry points make at most one
//! binding and one approval receipt.
use super::{
    CHALLENGE_MINUTES, COMMANDS, bindings, challenge_dto, coded, enqueue, input,
    membership_version, random_token, scope, service_scope, sha256_hex, uuid_param, web_base,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{
        channels::adapters::{Provider, identity, pairing},
        valid_dto_uuid,
    },
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

fn commands(body: &serde_json::Map<String, Value>, errors: &mut Vec<Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    match body.get("commands").and_then(Value::as_array) {
        Some(list) if (1..=COMMANDS.len()).contains(&list.len()) => {
            for v in list {
                match v.as_str().filter(|c| COMMANDS.contains(c)) {
                    Some(c) if !out.iter().any(|x| x == c) => out.push(c.to_owned()),
                    _ => {
                        errors.push(issue(
                            "commands",
                            "Expected distinct commands from: status, draft, file",
                        ));
                        return out;
                    }
                }
            }
        }
        _ => errors.push(issue(
            "commands",
            "Expected one to three commands from: status, draft, file",
        )),
    }
    // Stored in a canonical order, so the binding's scope compares exactly.
    out.sort_by_key(|c| COMMANDS.iter().position(|x| x == c));
    out
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    create_inner(&app, company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn create_inner(app: &App, company: String, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let company = uuid_param("companyId", &company)?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let project = match body.get("projectId").and_then(Value::as_str) {
        Some(s) if valid_dto_uuid(s) => s.to_ascii_lowercase(),
        _ => {
            errors.push(issue("projectId", "Invalid UUID"));
            String::new()
        }
    };
    let commands = commands(body, &mut errors);
    input::check_keys(body, &["projectId", "commands"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let bot: Option<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT id::text, status, bot_username FROM channel_telegram_bots WHERE company_id=$1::text::uuid",
    )
    .bind(&company)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let (bot, username) = match bot {
        Some((id, status, Some(name))) if status == "verified" => (id, name),
        _ => {
            return Err(coded(
                "channel_bot_unverified",
                "This company has no verified Telegram bot yet, so no chat can be bound. An owner or admin sets one up first.",
            ));
        }
    };
    sqlx::query("SELECT 1 FROM projects WHERE id=$1::text::uuid AND company_id=$2::text::uuid AND status<>'archived'")
        .bind(&project)
        .bind(&company)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::MissingDetail("That project is not an open project of this company."))?;
    if membership_version(&mut ctx.tx).await?.is_none() {
        return Err(Problem::Forbidden);
    }
    // One open challenge per person and bot.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('channel_challenge:' || $1 || auth.current_user_id()::text, 0))")
        .bind(&bot)
        .execute(&mut *ctx.tx)
        .await?;
    let bound: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM channel_bindings WHERE bot_id=$1::text::uuid
            AND user_id=auth.current_user_id() AND status='active')",
    )
    .bind(&bot)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if bound {
        return Err(coded(
            "channel_binding_exists",
            "You already have a chat bound to this company's bot. Disconnect it before binding another.",
        ));
    }
    sqlx::query(
        "UPDATE channel_binding_challenges SET state='superseded', code_hash=NULL
          WHERE bot_id=$1::text::uuid AND user_id=auth.current_user_id() AND state IN ('pending','claimed')",
    )
    .bind(&bot)
    .execute(&mut *ctx.tx)
    .await?;
    let code = random_token(24)?;
    let created: String = sqlx::query_scalar(
        "INSERT INTO channel_binding_challenges (tenant_id, company_id, bot_id, project_id, user_id,
            commands, code_hash, expires_at)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,auth.current_user_id(),$5,$6,
            now() + make_interval(mins => $7))
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&bot)
    .bind(&project)
    .bind(&commands)
    .bind(sha256_hex(&code))
    .bind(CHALLENGE_MINUTES)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let row = sqlx::query(concat!(challenge_sql!(), " WHERE c.id=$1::text::uuid"))
        .bind(&created)
        .fetch_one(&mut *ctx.tx)
        .await?;
    let mut dto = challenge_dto(&row)?;
    ctx.tx.commit().await?;
    dto["code"] = json!(code);
    dto["startCommand"] = json!(format!("/start {code}"));
    dto["deepLink"] = json!(format!("https://t.me/{username}?start={code}"));
    dto["botUsername"] = json!(username);
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}

pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(challenge): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "company.read").await?;
        let challenge = uuid_param("challengeId", &challenge)?;
        // Only the person who started it reads it here (owners review in the pairing queue).
        let (provider, company): (String, String) = sqlx::query_as(
            "SELECT provider, company_id::text FROM channel_binding_challenges
              WHERE id=$1::text::uuid AND user_id=auth.current_user_id()",
        )
        .bind(&challenge)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        let dto = if provider == "telegram" {
            let row = sqlx::query(concat!(
                challenge_sql!(),
                " WHERE c.id=$1::text::uuid AND c.user_id=auth.current_user_id()"
            ))
            .bind(&challenge)
            .fetch_one(&mut *ctx.tx)
            .await?;
            challenge_dto(&row)?
        } else {
            pairing::pairings(&mut ctx.tx, &ctx.role, &company, None, Some(&challenge))
                .await?
                .pop()
                .ok_or(Problem::Missing)?
        };
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn confirm(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(challenge): Path<String>,
    req: Request,
) -> Response {
    bind_reviewed(&app, challenge, req, false)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

/// What the person reviewed and now confirms.
enum Reviewed {
    /// Telegram's numeric user and chat (the existing body).
    Telegram { user: i64, chat: i64 },
    /// Another provider's exact reviewed tuple (opaque account-scoped references).
    Provider(Approval),
}

struct Approval {
    provider: String,
    account: String,
    account_version: i64,
    actor: String,
    conversation: String,
    project: String,
    commands: Vec<String>,
    expires_at: String,
}

fn uuid_field(body: &serde_json::Map<String, Value>, k: &str, errors: &mut Vec<Value>) -> String {
    match body.get(k).and_then(Value::as_str) {
        Some(s) if valid_dto_uuid(s) => s.to_ascii_lowercase(),
        _ => {
            errors.push(issue(k, "Invalid UUID"));
            String::new()
        }
    }
}

fn reviewed(body: &serde_json::Map<String, Value>) -> Result<Reviewed, Problem> {
    let mut errors = Vec::new();
    if !body.contains_key("provider") {
        let mut id = |k: &str| {
            let v = body.get(k).and_then(Value::as_i64);
            if v.is_none() {
                errors.push(issue(k, "Expected the identifier shown for the claimed chat"));
            }
            v.unwrap_or_default()
        };
        let user = id("externalUserId");
        let chat = id("chatId");
        input::check_keys(body, &["externalUserId", "chatId"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        return Ok(Reviewed::Telegram { user, chat });
    }
    let provider = match body.get("provider").and_then(Value::as_str) {
        Some(p) if Provider::parse(p).is_some() => p.to_owned(),
        _ => {
            errors.push(issue("provider", "Expected the provider you reviewed"));
            String::new()
        }
    };
    let account = uuid_field(body, "accountId", &mut errors);
    let account_version = match body.get("accountVersion").and_then(Value::as_i64) {
        Some(n) if (1..=i64::from(i32::MAX)).contains(&n) => n,
        _ => {
            errors.push(issue("accountVersion", "Expected the account version you reviewed"));
            0
        }
    };
    let actor = uuid_field(body, "actorRef", &mut errors);
    let conversation = uuid_field(body, "conversationRef", &mut errors);
    let project = uuid_field(body, "projectId", &mut errors);
    let commands = commands(body, &mut errors);
    let expires_at = match body.get("expiresAt").and_then(Value::as_str) {
        Some(s) if (1..=40).contains(&s.len()) => s.to_owned(),
        _ => {
            errors.push(issue("expiresAt", "Expected the expiry you reviewed"));
            String::new()
        }
    };
    input::check_keys(
        body,
        &[
            "provider",
            "accountId",
            "accountVersion",
            "actorRef",
            "conversationRef",
            "projectId",
            "commands",
            "expiresAt",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Reviewed::Provider(Approval {
        provider,
        account,
        account_version,
        actor,
        conversation,
        project,
        commands,
        expires_at,
    }))
}

fn mismatch() -> Problem {
    coded(
        "channel_identity_mismatch",
        "What you confirmed is not what claimed this pairing request now (another conversation or person, a changed provider account, project, commands or expiry). Nothing was bound; review the request again and confirm what it shows.",
    )
}

/// The one transactional implementation behind both entry points
/// (`POST /v1/channel-challenges/{id}/confirm` and `POST /v1/channel-pairings/{id}/approve`).
///
/// Under the challenge row lock it rechecks the initiating person, the open claim and the exact
/// reviewed identity (for other providers also the verified account and its version, serialized
/// with credential changes), then commits the binding, the confirmed challenge and the approval
/// receipt (written by the 0226/0244 trigger) together. With `replay`, an identical repeated
/// approval of a challenge it already confirmed answers that binding (200) and changes nothing.
pub(in crate::resources::channels) async fn bind_reviewed(
    app: &App,
    challenge: String,
    req: Request,
    replay: bool,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let challenge = uuid_param("challengeId", &challenge)?;
    let reviewed = reviewed(input::object(&req)?)?;
    // Only the person who started it sees it: another account's confirmation is a miss.
    let row = sqlx::query(concat!(
        "SELECT c.company_id::text, c.provider, c.account_id::text, c.bot_id::text,
                c.project_id::text, c.commands, c.state, c.expires_at > now() AS open, ",
        iso!("c.expires_at"),
        " AS expires_at, c.external_user_id, c.chat_id, c.external_display,
                c.claimed_actor_ref_id::text AS actor_ref,
                c.claimed_conversation_ref_id::text AS conversation_ref,
                (SELECT name FROM companies k WHERE k.id=c.company_id) AS company_name,
                (SELECT name FROM projects p WHERE p.id=c.project_id) AS project_name
           FROM channel_binding_challenges c
          WHERE c.id=$1::text::uuid AND c.user_id=auth.current_user_id()
          FOR UPDATE OF c"
    ))
    .bind(&challenge)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let provider: String = row.try_get("provider")?;
    let account: String = row.try_get("account_id")?;
    let state: String = row.try_get("state")?;
    let commands: Vec<String> = row.try_get("commands")?;
    let project: String = row.try_get("project_id")?;
    let actor_ref: Option<String> = row.try_get("actor_ref")?;
    let conversation_ref: Option<String> = row.try_get("conversation_ref")?;
    // The reviewed tuple, compared with the locked challenge (and, for a replay, its binding).
    let same_claim = match &reviewed {
        Reviewed::Telegram { user, chat } => {
            provider == "telegram"
                && row.try_get::<Option<i64>, _>("external_user_id")? == Some(*user)
                && row.try_get::<Option<i64>, _>("chat_id")? == Some(*chat)
        }
        Reviewed::Provider(a) => {
            provider != "telegram"
                && a.provider == provider
                && a.account == account
                && actor_ref.as_deref() == Some(a.actor.as_str())
                && conversation_ref.as_deref() == Some(a.conversation.as_str())
                && a.project == project
                && a.commands == commands
                && a.expires_at == row.try_get::<&str, _>("expires_at")?
        }
    };
    if replay && state == "confirmed" && same_claim {
        let bound: Option<String> = sqlx::query_scalar(
            "SELECT b.id::text FROM channel_bindings b
              WHERE b.challenge_id=$1::text::uuid AND b.user_id=auth.current_user_id()
                AND b.account_id=$2::text::uuid AND b.actor_ref_id::text IS NOT DISTINCT FROM $3
                AND b.conversation_ref_id::text IS NOT DISTINCT FROM $4",
        )
        .bind(&challenge)
        .bind(&account)
        .bind(&actor_ref)
        .bind(&conversation_ref)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        if let Some(binding) = bound {
            let dto = bindings(&mut ctx.tx, &ctx.role, None, Some(&binding))
                .await?
                .pop()
                .ok_or(Problem::Internal)?;
            ctx.tx.commit().await?;
            return Ok(Entity(dto).into_response());
        }
    }
    if state != "claimed" || !row.try_get::<bool, _>("open")? {
        return Err(coded(
            "channel_challenge_closed",
            "This binding challenge is no longer waiting for confirmation (it expired, was replaced, was already used or has not been claimed from the provider yet). Start a new one.",
        ));
    }
    if !same_claim {
        return Err(if provider == "telegram" {
            coded(
                "channel_identity_mismatch",
                "The chat you confirmed is not the one that claimed this challenge. Nothing was bound; review the identified chat and confirm again.",
            )
        } else {
            mismatch()
        });
    }
    if let Reviewed::Provider(a) = &reviewed {
        // Serialized with credential and identity changes of the account (`identity`).
        identity::lock_account(&mut ctx.tx, &account).await?;
        let (version, status): (i32, String) = sqlx::query_as(
            "SELECT version, status FROM channel_accounts WHERE id=$1::text::uuid",
        )
        .bind(&account)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        if status != "verified" {
            return Err(coded(
                "channel_account_unverified",
                "This provider's account is no longer verified, so nothing can be bound to it. Nothing was bound.",
            ));
        }
        if i64::from(version) != a.account_version {
            return Err(mismatch());
        }
    }
    let project_name: Option<String> = row.try_get("project_name")?;
    let Some(project_name) = project_name else {
        return Err(Problem::MissingDetail(
            "The project of this challenge is no longer visible to you.",
        ));
    };
    let version = membership_version(&mut ctx.tx)
        .await?
        .ok_or(Problem::Forbidden)?;
    let company: String = row.try_get("company_id")?;
    let bot: Option<String> = row.try_get("bot_id")?;
    let exists = |e: sqlx::Error| match e.as_database_error().and_then(|d| d.code()) {
        Some(c) if c == "23505" => coded(
            "channel_binding_exists",
            "That conversation, account or person is already bound to this company's provider account. Disconnect the existing binding first; nothing was bound.",
        ),
        _ => Problem::from(e),
    };
    let inserted = match &reviewed {
        Reviewed::Telegram { user, chat } => sqlx::query_scalar::<_, String>(
            "INSERT INTO channel_bindings (tenant_id, company_id, bot_id, project_id, user_id, challenge_id,
                external_user_id, chat_id, external_display, commands, membership_version)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,auth.current_user_id(),
                $5::text::uuid,$6,$7,$8,$9,$10)
             RETURNING id::text",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&bot)
        .bind(&project)
        .bind(&challenge)
        .bind(user)
        .bind(chat)
        .bind(row.try_get::<Option<&str>, _>("external_display")?)
        .bind(&commands)
        .bind(version)
        .fetch_one(&mut *ctx.tx)
        .await
        .map_err(exists)?,
        // Scope and destination come from the locked challenge, never from the body.
        Reviewed::Provider(_) => sqlx::query_scalar::<_, String>(
            "INSERT INTO channel_bindings (tenant_id, company_id, provider, account_id, project_id,
                user_id, challenge_id, actor_ref_id, conversation_ref_id, external_display, commands,
                membership_version)
             VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5::text::uuid,
                auth.current_user_id(),$6::text::uuid,$7::text::uuid,$8::text::uuid,$9,$10,$11)
             RETURNING id::text",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&provider)
        .bind(&account)
        .bind(&project)
        .bind(&challenge)
        .bind(&actor_ref)
        .bind(&conversation_ref)
        .bind(row.try_get::<Option<&str>, _>("external_display")?)
        .bind(&commands)
        .bind(version)
        .fetch_one(&mut *ctx.tx)
        .await
        .map_err(exists)?,
    };
    sqlx::query(
        "UPDATE channel_binding_challenges SET state='confirmed', confirmed_at=now() WHERE id=$1::text::uuid",
    )
    .bind(&challenge)
    .execute(&mut *ctx.tx)
    .await?;
    let dto = bindings(&mut ctx.tx, &ctx.role, None, Some(&inserted))
        .await?
        .pop()
        .ok_or(Problem::Internal)?;
    let company_name: String = row.try_get("company_name")?;
    ctx.tx.commit().await?;
    // Telegram: the chat learns it is bound (sent as the service principal, after the binding
    // committed). Other providers send nothing here: their delivery dispatch is not qualified.
    if let (Reviewed::Telegram { chat, .. }, Some(bot)) = (&reviewed, &bot) {
        let tenant = ctx.tenant.clone();
        let mut svc = service_scope(app.db.begin().await?, tenant.clone()).await?;
        let text = format!(
            "This chat is now connected to {company_name} ({project_name}). Commands: {}. Approvals, launches and spending stay in AI Company OS: {}",
            commands
                .iter()
                .map(|c| if c == "draft" {
                    "/draft <what you want>".to_owned()
                } else {
                    format!("/{c}")
                })
                .collect::<Vec<_>>()
                .join(", "),
            web_base()
        );
        enqueue(
            &mut svc.tx,
            &tenant,
            &company,
            bot,
            Some(&inserted),
            None,
            *chat,
            "notice",
            &text,
            None,
        )
        .await?;
        svc.tx.commit().await?;
        super::delivery::drain(app, &tenant, bot).await;
    }
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}
