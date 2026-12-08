//! `GET /v1/companies/{company_id}/channels/telegram`: the company's bot (as every member may see
//! it; references and the webhook path only for owners and admins), the caller's open challenge
//! and the bindings the caller may see.
//!
//! `PUT` (owners and admins): set the bot's secret-store references (`expectedVersion` 0 creates)
//! and verify its identity with `getMe` through the adapter. While the adapter is not qualified
//! the bot is saved `unverified` (`adapter_not_qualified`) and nothing reaches Telegram.
use super::{
    Filter, bindings_where, challenge_dto, input, manager, scope, telegram, uuid_param,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{ensure_company, secrets},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

pub(super) async fn overview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "company.read").await?;
        let company = uuid_param("companyId", &company)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let dto = view(&app, &mut ctx, &company).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

const BOT: &str = concat!(
    r#"SELECT id::text, endpoint_id::text, token_ref, webhook_secret_ref, status, verification_note,
       bot_user_id, bot_username, version, "#,
    iso!("verified_at"),
    r#" AS verified_at
  FROM channel_telegram_bots WHERE company_id=$1::text::uuid"#
);

pub(super) async fn view(
    app: &App,
    ctx: &mut super::TenantScope,
    company: &str,
) -> Result<Value, Problem> {
    let managing = manager(&ctx.role);
    let bot = sqlx::query(BOT)
        .bind(company)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .map(|r| -> Result<Value, Problem> {
            let secret = |k: &str| -> Result<Value, Problem> {
                Ok(if managing {
                    json!(r.try_get::<&str, _>(k)?)
                } else {
                    Value::Null
                })
            };
            Ok(json!({
                "id": r.try_get::<&str,_>("id")?,
                "status": r.try_get::<&str,_>("status")?,
                "verificationNote": r.try_get::<Option<&str>,_>("verification_note")?,
                "username": r.try_get::<Option<&str>,_>("bot_username")?,
                "botUserId": r.try_get::<Option<i64>,_>("bot_user_id")?,
                "verifiedAt": r.try_get::<Option<&str>,_>("verified_at")?,
                "version": r.try_get::<i32,_>("version")?,
                "tokenRef": secret("token_ref")?,
                "webhookSecretRef": secret("webhook_secret_ref")?,
                "webhookPath": if managing {
                    json!(format!("/webhooks/telegram/{}", r.try_get::<&str,_>("endpoint_id")?))
                } else { Value::Null },
            }))
        })
        .transpose()?;
    let challenge = sqlx::query(concat!(
        challenge_sql!(),
        " WHERE c.company_id=$1::text::uuid AND c.user_id=auth.current_user_id()
            AND c.provider='telegram' AND c.state IN ('pending','claimed') AND c.expires_at > now()
          ORDER BY c.created_at DESC LIMIT 1"
    ))
    .bind(company)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .as_ref()
    .map(challenge_dto)
    .transpose()?;
    // Telegram's page lists Telegram bindings; other providers list theirs on their own page.
    let list = bindings_where(
        &mut ctx.tx,
        &ctx.role,
        Filter {
            company: Some(company),
            provider: Some("telegram"),
            ..Filter::default()
        },
    )
    .await?;
    let can_bind = aicos_authz::can(&ctx.role, "task.write");
    Ok(json!({
        "companyId": company,
        "adapter": {
            "provider": "telegram",
            "qualification": "not_yet_qualified",
            "available": telegram::adapter(app).is_some(),
        },
        "bot": bot,
        "challenge": challenge,
        "bindings": list,
        "viewer": {
            "canConfigure": aicos_authz::can(&ctx.role, "integration.manage"),
            "canBind": can_bind,
            "seesAllBindings": managing,
        },
    }))
}

fn reference(body: &serde_json::Map<String, Value>, k: &str, errors: &mut Vec<Value>) -> String {
    match body.get(k).and_then(Value::as_str) {
        Some(s)
            if (s.starts_with("vault:") || s.starts_with("env:"))
                && s.len() <= 134
                && s.split_once(':').is_some_and(|(_, n)| {
                    !n.is_empty()
                        && n.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
                }) =>
        {
            s.to_owned()
        }
        _ => {
            errors.push(issue(k, "Expected a secret reference (vault:NAME or env:NAME)"));
            String::new()
        }
    }
}

pub(super) async fn configure(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    configure_inner(&app, company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn configure_inner(app: &App, company: String, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "integration.manage").await?;
    let company = uuid_param("companyId", &company)?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let token_ref = reference(body, "tokenRef", &mut errors);
    let secret_ref = reference(body, "webhookSecretRef", &mut errors);
    if token_ref == secret_ref && !token_ref.is_empty() {
        errors.push(issue(
            "webhookSecretRef",
            "The webhook secret must differ from the bot token",
        ));
    }
    let expected = body
        .get("expectedVersion")
        .and_then(Value::as_i64)
        .filter(|n| (0..=i64::from(i32::MAX)).contains(n));
    if expected.is_none() {
        errors.push(issue(
            "expectedVersion",
            "Expected the bot's current version (0 to create)",
        ));
    }
    input::check_keys(
        body,
        &["tokenRef", "webhookSecretRef", "expectedVersion"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let expected = expected.unwrap_or_default() as i32;
    ensure_company(&mut ctx.tx, &company).await?;
    secrets::assert_references(
        app,
        &mut ctx.tx,
        &ctx.tenant,
        &company,
        &[
            ("tokenRef", Some(token_ref.as_str())),
            ("webhookSecretRef", Some(secret_ref.as_str())),
        ],
    )
    .await?;
    let stored: Option<(i32, Option<i64>)> = sqlx::query_as(
        "SELECT version, bot_user_id FROM channel_telegram_bots WHERE company_id=$1::text::uuid FOR UPDATE",
    )
    .bind(&company)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let current = stored.map(|s| s.0);
    if current.unwrap_or(0) != expected {
        return Err(Problem::PreconditionFailed(
            "The bot changed since you opened it.",
            current,
        ));
    }
    // Identity first: a bot is verified only by what the adapter read for this token now.
    let (status, note, identity) = match telegram::adapter(app) {
        None => ("unverified", Some("adapter_not_qualified"), None),
        Some(adapter) => {
            match secrets::credential(
                app,
                &mut ctx,
                &company,
                Some(&token_ref),
                "the Telegram adapter",
            )
            .await
            {
                Err(Problem::LifecycleConflict(_) | Problem::NotReadyDetail(_)) | Ok(None) => {
                    ("unverified", Some("credential_unavailable"), None)
                }
                Err(e) => return Err(e),
                Ok(Some(token)) => match adapter.identity(&token).await {
                    telegram::Identity::Bot { id, username } => {
                        ("verified", None, Some((id, username)))
                    }
                    telegram::Identity::Rejected => ("unverified", Some("token_rejected"), None),
                    telegram::Identity::Unavailable => {
                        ("unverified", Some("provider_unavailable"), None)
                    }
                },
            }
        }
    };
    let (bot_id, username) = identity.map_or((None, None), |(i, u)| (Some(i), Some(u)));
    // Bindings name conversations with one bot: another bot never inherits them.
    if let (Some((_, Some(previous))), Some(next)) = (stored, bot_id)
        && previous != next
    {
        let bound: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM channel_bindings b JOIN channel_telegram_bots t
                 ON t.tenant_id=b.tenant_id AND t.id=b.bot_id
              WHERE t.company_id=$1::text::uuid AND b.status='active')",
        )
        .bind(&company)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if bound {
            return Err(super::coded(
                "channel_bot_in_use",
                "That token belongs to a different bot, and chats are still bound to the current one. Disconnect them first; nothing was changed.",
            ));
        }
    }
    let written = if current.is_none() {
        sqlx::query(
            "INSERT INTO channel_telegram_bots (tenant_id, company_id, token_ref, webhook_secret_ref,
                status, verification_note, bot_user_id, bot_username, verified_at, created_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7,$8,
                CASE WHEN $5='verified' THEN now() END, auth.current_user_id())",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&token_ref)
        .bind(&secret_ref)
        .bind(status)
        .bind(note)
        .bind(bot_id)
        .bind(&username)
        .execute(&mut *ctx.tx)
        .await
    } else {
        sqlx::query(
            "UPDATE channel_telegram_bots SET token_ref=$2, webhook_secret_ref=$3, status=$4,
                verification_note=$5, bot_user_id=$6, bot_username=$7,
                verified_at=CASE WHEN $4='verified' THEN now() END, version=version+1, updated_at=now()
              WHERE company_id=$1::text::uuid",
        )
        .bind(&company)
        .bind(&token_ref)
        .bind(&secret_ref)
        .bind(status)
        .bind(note)
        .bind(bot_id)
        .bind(&username)
        .execute(&mut *ctx.tx)
        .await
    };
    written.map_err(|e| match e.as_database_error().and_then(|d| d.code()) {
        Some(c) if c == "23505" => Problem::PreconditionFailed("The bot changed since you opened it.", None),
        _ => Problem::from(e),
    })?;
    let dto = view(app, &mut ctx, &company).await?;
    ctx.tx.commit().await?;
    Ok(Entity(dto).into_response())
}
