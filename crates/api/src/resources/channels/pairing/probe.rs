//! Provider tests (ADR-0232 addendum): one observation per operation, pinned to the bot version
//! and identity, current for a day.
//!
//! `POST /v1/companies/{id}/channels/telegram/tests` with `{operation}`:
//! - `credential` (owners and admins): read the bot identity with the current token; it passes
//!   only when the provider answers with the bot the company verified.
//! - `text_send`, `document_send`, `image_send` (the bound person, with `bindingId` of their own
//!   active binding): send a labelled test message, text file or 1×1 PNG to their own chat. It
//!   passes only with the provider's message id; no answer is `unknown` and is never resent.
use super::{TEST_HOURS, Tx, coded, input, scope, telegram, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{ensure_company, secrets},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

const OPERATIONS: [&str; 4] = ["credential", "text_send", "document_send", "image_send"];

/// A 1×1 transparent PNG: the image a send test delivers.
const TEST_PNG: [u8; 67] = [
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
    0x42, 0x60, 0x82,
];

macro_rules! tests_sql {
    () => {
        concat!(
    r#"SELECT t.id::text AS id, t.operation, t.outcome, t.reason, t.provider_status,
       t.provider_message_id, t.bot_user_id, t.bot_version, t.binding_id::text AS binding_id,
       t.chat_id, t.tested_by::text AS tested_by,
       (SELECT m.display_name FROM auth.tenant_members() m WHERE m.user_id=t.tested_by) AS tested_by_name,
       t.expires_at > now() AND t.bot_version = b.version AS current, "#,
    iso!("t.observed_at"),
    " AS observed_at, ",
    iso!("t.expires_at"),
    r#" AS expires_at
  FROM channel_provider_tests t
  JOIN channel_telegram_bots b ON b.tenant_id=t.tenant_id AND b.id=t.bot_id"#
        )
    };
}

fn dto(r: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    let binding = match (
        r.try_get::<Option<&str>, _>("binding_id")?,
        r.try_get::<Option<i64>, _>("chat_id")?,
    ) {
        (Some(id), Some(chat)) => json!({"id": id, "chatId": chat}),
        _ => Value::Null,
    };
    Ok(json!({
        "id": r.try_get::<&str,_>("id")?,
        "operation": r.try_get::<&str,_>("operation")?,
        "outcome": r.try_get::<&str,_>("outcome")?,
        "reason": r.try_get::<Option<&str>,_>("reason")?,
        "providerStatus": r.try_get::<Option<i32>,_>("provider_status")?,
        "providerMessageId": r.try_get::<Option<i64>,_>("provider_message_id")?,
        "botUserId": r.try_get::<Option<i64>,_>("bot_user_id")?,
        "botVersion": r.try_get::<i32,_>("bot_version")?,
        "binding": binding,
        "testedBy": {"id": r.try_get::<&str,_>("tested_by")?,
                     "displayName": r.try_get::<Option<&str>,_>("tested_by_name")?},
        "observedAt": r.try_get::<&str,_>("observed_at")?,
        "expiresAt": r.try_get::<&str,_>("expires_at")?,
        "current": r.try_get::<bool,_>("current")?,
    }))
}

/// The latest visible observation of each operation for this bot.
pub(super) async fn latest(tx: &mut Tx, bot: &str) -> Result<Vec<Value>, Problem> {
    let rows = sqlx::query(concat!(
        "SELECT * FROM (", tests_sql!(), " WHERE t.bot_id=$1::text::uuid) x
          WHERE x.id IN (SELECT DISTINCT ON (operation) id::text FROM channel_provider_tests
                          WHERE bot_id=$1::text::uuid ORDER BY operation, observed_at DESC, id DESC)
          ORDER BY array_position(ARRAY['credential','text_send','document_send','image_send'], x.operation)"
    ))
    .bind(bot)
    .fetch_all(&mut **tx)
    .await?;
    rows.iter().map(dto).collect()
}

/// The bot's current passed credential test (same version, not expired), if any.
pub(super) async fn current_credential(tx: &mut Tx, bot: &str) -> Result<Option<Value>, Problem> {
    let row = sqlx::query(concat!(
        tests_sql!(),
        " WHERE t.bot_id=$1::text::uuid AND t.operation='credential'
          ORDER BY t.observed_at DESC, t.id DESC LIMIT 1"
    ))
    .bind(bot)
    .fetch_optional(&mut **tx)
    .await?;
    row.as_ref().map(dto).transpose()
}

pub(super) fn passed_and_current(test: &Option<Value>) -> bool {
    test.as_ref()
        .is_some_and(|t| t["outcome"] == "passed" && t["current"] == true)
}

pub(super) async fn run(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    run_inner(&app, company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn run_inner(app: &App, company: String, req: Request) -> Result<Response, Problem> {
    let body = input::object(&req)?;
    let operation = body
        .get("operation")
        .and_then(Value::as_str)
        .filter(|o| OPERATIONS.contains(o))
        .map(str::to_owned);
    let credential = operation.as_deref() == Some("credential");
    let mut ctx = scope(
        app,
        req.headers(),
        None,
        if credential {
            "integration.manage"
        } else {
            "task.write"
        },
    )
    .await?;
    let company = uuid_param("companyId", &company)?;
    let mut errors = Vec::new();
    if operation.is_none() {
        errors.push(issue(
            "operation",
            "Expected one of: credential, text_send, document_send, image_send",
        ));
    }
    let binding = match body.get("bindingId") {
        None | Some(Value::Null) if credential || operation.is_none() => None,
        Some(Value::String(s)) if !credential => match crate::http::parsed_uuid(s) {
            Some(u) => Some(u.to_string()),
            None => {
                errors.push(issue("bindingId", "Invalid UUID"));
                None
            }
        },
        _ => {
            errors.push(issue(
                "bindingId",
                if credential {
                    "A credential test names no binding"
                } else {
                    "Expected your own active binding to send the test to"
                },
            ));
            None
        }
    };
    input::check_keys(body, &["operation", "bindingId"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let operation = operation.unwrap_or_default();
    ensure_company(&mut ctx.tx, &company).await?;
    // Members read the bot row but may not lock it (locking needs the managers' UPDATE policy).
    let bot = sqlx::query(if credential {
        "SELECT id::text, status, version, bot_user_id, token_ref,
                coalesce(backoff_until > now(), false) AS backing_off
           FROM channel_telegram_bots WHERE company_id=$1::text::uuid FOR UPDATE"
    } else {
        "SELECT id::text, status, version, bot_user_id, token_ref,
                coalesce(backoff_until > now(), false) AS backing_off
           FROM channel_telegram_bots WHERE company_id=$1::text::uuid"
    })
    .bind(&company)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::MissingDetail("This company has no Telegram bot."))?;
    let bot_id: String = bot.try_get("id")?;
    let version: i32 = bot.try_get("version")?;
    let pinned: Option<i64> = bot.try_get("bot_user_id")?;
    let token_ref: String = bot.try_get("token_ref")?;
    if bot.try_get::<&str, _>("status")? != "verified" || pinned.is_none() {
        return Err(coded(
            "channel_bot_unverified",
            "This company has no verified Telegram bot, so nothing can be tested yet.",
        ));
    }
    // A send test goes only to the caller's own active binding, at its current revision.
    let target: Option<(i64, i32)> = match &binding {
        None => None,
        Some(b) => Some(
            sqlx::query_as(
                "SELECT chat_id, revision FROM channel_bindings
                  WHERE id=$1::text::uuid AND company_id=$2::text::uuid
                    AND user_id=auth.current_user_id() AND status='active' FOR SHARE",
            )
            .bind(b)
            .bind(&company)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::MissingDetail(
                "Send tests go only to your own connected chat.",
            ))?,
        ),
    };
    let (outcome, reason, status, message, observed_bot) = if !credential
        && bot.try_get::<bool, _>("backing_off")?
    {
        ("rate_limited", Some("rate_limited"), None, None, pinned)
    } else {
        match telegram::adapter(app) {
            None => (
                "unavailable",
                Some("adapter_not_qualified"),
                None,
                None,
                None,
            ),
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
                    Ok(None) | Err(Problem::LifecycleConflict(_) | Problem::NotReadyDetail(_)) => (
                        "unavailable",
                        Some("credential_unavailable"),
                        None,
                        None,
                        None,
                    ),
                    Err(e) => return Err(e),
                    Ok(Some(token)) => {
                        if credential {
                            match adapter.identity(&token).await {
                                telegram::Identity::Bot { id, .. } if Some(id) == pinned => {
                                    ("passed", None, Some(200), None, Some(id))
                                }
                                telegram::Identity::Bot { id, .. } => {
                                    ("failed", Some("bot_changed"), Some(200), None, Some(id))
                                }
                                telegram::Identity::Rejected => {
                                    ("failed", Some("token_rejected"), None, None, None)
                                }
                                telegram::Identity::Unavailable => (
                                    "unavailable",
                                    Some("provider_unavailable"),
                                    None,
                                    None,
                                    None,
                                ),
                            }
                        } else {
                            let chat = target.map(|t| t.0).unwrap_or_default();
                            let caption =
                                "AI Company OS delivery test. You can ignore or delete it.";
                            let sent = match operation.as_str() {
                                "text_send" => adapter.send(&token, chat, caption).await,
                                "document_send" => {
                                    let text = format!("{caption}\n");
                                    adapter
                                        .send_file(
                                            &token,
                                            chat,
                                            &telegram::FileSend {
                                                image: false,
                                                name: "aicos-delivery-test.txt",
                                                mime: "text/plain; charset=utf-8",
                                                bytes: text.as_bytes(),
                                                caption,
                                            },
                                        )
                                        .await
                                }
                                _ => {
                                    adapter
                                        .send_file(
                                            &token,
                                            chat,
                                            &telegram::FileSend {
                                                image: true,
                                                name: "aicos-delivery-test.png",
                                                mime: "image/png",
                                                bytes: &TEST_PNG,
                                                caption,
                                            },
                                        )
                                        .await
                                }
                            };
                            match sent {
                                telegram::Sent::Delivered(m) => {
                                    ("passed", None, Some(200), Some(m), pinned)
                                }
                                telegram::Sent::RateLimited(seconds) => {
                                    sqlx::query(
                                        "UPDATE channel_telegram_bots SET backoff_until=now() + make_interval(secs => $2)
                                          WHERE id=$1::text::uuid",
                                    )
                                    .bind(&bot_id)
                                    .bind(seconds as f64)
                                    .execute(&mut *ctx.tx)
                                    .await?;
                                    (
                                        "rate_limited",
                                        Some("rate_limited"),
                                        Some(429),
                                        None,
                                        pinned,
                                    )
                                }
                                telegram::Sent::Rejected(s, r) => {
                                    ("failed", Some(r), Some(s), None, pinned)
                                }
                                telegram::Sent::Unreached => (
                                    "unavailable",
                                    Some("provider_unreachable"),
                                    None,
                                    None,
                                    pinned,
                                ),
                                telegram::Sent::Unknown(s) => {
                                    ("unknown", Some("ambiguous_delivery"), s, None, pinned)
                                }
                            }
                        }
                    }
                }
            }
        }
    };
    let id: String = sqlx::query_scalar(
        "INSERT INTO channel_provider_tests (tenant_id, company_id, bot_id, bot_version, bot_user_id,
            operation, binding_id, binding_revision, chat_id, outcome, reason, provider_status,
            provider_message_id, expires_at, tested_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7::text::uuid,$8,$9,$10,$11,$12,$13,
            clock_timestamp() + make_interval(hours => $14), auth.current_user_id())
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&bot_id)
    .bind(version)
    .bind(observed_bot)
    .bind(&operation)
    .bind(&binding)
    .bind(target.map(|t| t.1))
    .bind(target.map(|t| t.0))
    .bind(outcome)
    .bind(reason)
    .bind(status.map(i32::from))
    .bind(message)
    .bind(TEST_HOURS)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let row = sqlx::query(concat!(tests_sql!(), " WHERE t.id=$1::text::uuid"))
        .bind(&id)
        .fetch_one(&mut *ctx.tx)
        .await?;
    let dto = dto(&row)?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_test_image_is_a_png() {
        assert_eq!(&TEST_PNG[..8], b"\x89PNG\r\n\x1a\n");
        assert_eq!(&TEST_PNG[TEST_PNG.len() - 8..TEST_PNG.len() - 4], b"IEND");
    }

    #[test]
    fn only_current_passes_count() {
        assert!(passed_and_current(&Some(
            json!({"outcome":"passed","current":true})
        )));
        assert!(!passed_and_current(&Some(
            json!({"outcome":"passed","current":false})
        )));
        assert!(!passed_and_current(&Some(
            json!({"outcome":"failed","current":true})
        )));
        assert!(!passed_and_current(&None));
    }
}
