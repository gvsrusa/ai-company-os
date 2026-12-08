//! File return requests (ADR-0232 addendum).
//!
//! `/file` in a bound chat records a request (see [`record`]). Then, for its bound person or an
//! owner/admin:
//! - `GET /v1/channel-return-requests/{id}`: the request, its pinned destination, the reviewed
//!   selection and the delivery attempt with the provider's receipt.
//! - `GET …/sources`: artifacts both the reviewer and the bound person may disclose to that chat.
//! - `GET …/preview?artifactId=`: the exact destination, file kind, MIME type, size and digest, the
//!   current credential test and what transferring a provider-controlled copy means.
//! - `POST …/confirm` `{artifactId, sha256, bindingRevision, expectedVersion}`: pin the selection
//!   and queue one keyed delivery attempt. Repeating the same confirmation answers it again; a
//!   different one is refused.
//! - `POST …/reject` `{expectedVersion}`: decline it; nothing is sent.
use super::{
    NOTE_MAX, REQUEST_HOURS, TenantScope, Tx, act_as, coded, deliver, input, manager, probe, scope,
    source, uuid_param,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId, parsed_uuid},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, RawQuery, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

/// Record a `/file` request from a bound chat, as the bound person (the ingress has switched the
/// transaction to them). The request pins the binding's current revision, provider account,
/// sender and conversation, and the inbound update.
pub(in crate::resources::channels) async fn record(
    tx: &mut Tx,
    binding: &str,
    update_id: i64,
    message_id: i64,
    note: &str,
) -> Result<String, Problem> {
    let note: String = note
        .chars()
        .filter(|c| !c.is_control())
        .take(NOTE_MAX)
        .collect();
    let note = Some(note.trim().to_owned()).filter(|n| !n.is_empty());
    Ok(sqlx::query_scalar(
        "INSERT INTO channel_return_requests (tenant_id, company_id, project_id, bot_id, binding_id,
            binding_revision, user_id, external_user_id, chat_id, update_id, message_id, note, expires_at)
         SELECT b.tenant_id, b.company_id, b.project_id, b.bot_id, b.id, b.revision, b.user_id,
            b.external_user_id, b.chat_id, $2, $3, $4, now() + make_interval(hours => $5)
           FROM channel_bindings b WHERE b.id=$1::text::uuid
         RETURNING id::text",
    )
    .bind(binding)
    .bind(update_id)
    .bind(message_id)
    .bind(note)
    .bind(REQUEST_HOURS)
    .fetch_one(&mut **tx)
    .await?)
}

macro_rules! requests_sql {
    () => {
        concat!(
    r#"SELECT r.id::text AS id, r.company_id::text AS company_id, r.project_id::text AS project_id,
       p.name AS project_name, r.bot_id::text AS bot_id, r.binding_id::text AS binding_id,
       r.binding_revision, b.status AS binding_status, b.revision AS binding_current_revision,
       r.user_id::text AS user_id, r.user_id = auth.current_user_id() AS mine,
       (SELECT m.display_name FROM auth.tenant_members() m WHERE m.user_id=r.user_id) AS person_name,
       r.external_user_id, r.chat_id, b.external_display, r.note, r.state, r.version,
       r.expires_at <= now() AS expired, r.decided_by::text AS decided_by,
       (SELECT m.display_name FROM auth.tenant_members() m WHERE m.user_id=r.decided_by) AS decided_by_name, "#,
    iso!("r.created_at"),
    " AS created_at, ",
    iso!("r.expires_at"),
    " AS expires_at, ",
    iso!("r.decided_at"),
    r#" AS decided_at,
       s.id::text AS selection_id, s.artifact_id::text AS artifact_id, s.sha256, s.mime, s.file_kind,
       s.file_name, s.size_bytes, s.bot_version, s.bot_user_id, s.reviewed_by::text AS reviewed_by, "#,
    iso!("s.created_at"),
    r#" AS selected_at,
       a.id::text AS attempt_id, a.state AS attempt_state, a.attempt_count, a.provider_message_id,
       a.provider_status, a.reason AS attempt_reason, a.in_flight_at_disconnect, "#,
    iso!("a.not_before"),
    " AS not_before, ",
    iso!("a.finished_at"),
    r#" AS finished_at
  FROM channel_return_requests r
  LEFT JOIN projects p ON p.tenant_id=r.tenant_id AND p.id=r.project_id
  LEFT JOIN channel_bindings b ON b.tenant_id=r.tenant_id AND b.id=r.binding_id
  LEFT JOIN channel_return_selections s ON s.tenant_id=r.tenant_id AND s.request_id=r.id
  LEFT JOIN channel_return_attempts a ON a.tenant_id=r.tenant_id AND a.selection_id=s.id"#
        )
    };
}

fn request_dto(r: &sqlx::postgres::PgRow, role: &str) -> Result<Value, Problem> {
    let state: &str = r.try_get("state")?;
    let expired: bool = r.try_get("expired")?;
    let shown = if state == "pending" && expired {
        "expired"
    } else {
        state
    };
    let mine: bool = r.try_get("mine")?;
    let selection = match r.try_get::<Option<&str>, _>("selection_id")? {
        None => Value::Null,
        Some(id) => json!({
            "id": id,
            "source": {
                "kind": "artifact",
                "artifactId": r.try_get::<Option<&str>,_>("artifact_id")?,
                "sha256": r.try_get::<Option<&str>,_>("sha256")?,
                "mime": r.try_get::<Option<&str>,_>("mime")?,
                "sizeBytes": r.try_get::<Option<i32>,_>("size_bytes")?,
                "fileKind": r.try_get::<Option<&str>,_>("file_kind")?,
                "fileName": r.try_get::<Option<&str>,_>("file_name")?,
            },
            "botVersion": r.try_get::<Option<i32>,_>("bot_version")?,
            "botUserId": r.try_get::<Option<i64>,_>("bot_user_id")?,
            "reviewedBy": r.try_get::<Option<&str>,_>("reviewed_by")?,
            "selectedAt": r.try_get::<Option<&str>,_>("selected_at")?,
        }),
    };
    let delivery = match r.try_get::<Option<&str>, _>("attempt_id")? {
        None => Value::Null,
        Some(id) => json!({
            "id": id,
            "state": r.try_get::<Option<&str>,_>("attempt_state")?,
            "attemptCount": r.try_get::<Option<i32>,_>("attempt_count")?,
            "providerMessageId": r.try_get::<Option<i64>,_>("provider_message_id")?,
            "providerStatus": r.try_get::<Option<i32>,_>("provider_status")?,
            "reason": r.try_get::<Option<&str>,_>("attempt_reason")?,
            "inFlightAtDisconnect": r.try_get::<Option<bool>,_>("in_flight_at_disconnect")?,
            "notBefore": r.try_get::<Option<&str>,_>("not_before")?,
            "finishedAt": r.try_get::<Option<&str>,_>("finished_at")?,
        }),
    };
    let binding_status = r
        .try_get::<Option<&str>, _>("binding_status")?
        .unwrap_or("disconnected");
    Ok(json!({
        "id": r.try_get::<&str,_>("id")?,
        "provider": "telegram",
        "companyId": r.try_get::<&str,_>("company_id")?,
        "projectId": r.try_get::<&str,_>("project_id")?,
        "projectName": r.try_get::<Option<&str>,_>("project_name")?,
        "state": shown,
        "version": r.try_get::<i32,_>("version")?,
        "requester": {
            "person": {"id": r.try_get::<&str,_>("user_id")?,
                       "displayName": r.try_get::<Option<&str>,_>("person_name")?, "isYou": mine},
            "external": {"userId": r.try_get::<i64,_>("external_user_id")?,
                         "chatId": r.try_get::<i64,_>("chat_id")?,
                         "display": r.try_get::<Option<&str>,_>("external_display")?},
        },
        "binding": {
            "id": r.try_get::<&str,_>("binding_id")?,
            "revision": r.try_get::<i32,_>("binding_revision")?,
            "status": binding_status,
            "currentRevision": r.try_get::<Option<i32>,_>("binding_current_revision")?,
        },
        "note": r.try_get::<Option<&str>,_>("note")?,
        "receivedAt": r.try_get::<&str,_>("created_at")?,
        "expiresAt": r.try_get::<&str,_>("expires_at")?,
        "decidedAt": r.try_get::<Option<&str>,_>("decided_at")?,
        "decidedBy": match r.try_get::<Option<&str>,_>("decided_by")? {
            Some(id) => json!({"id": id, "displayName": r.try_get::<Option<&str>,_>("decided_by_name")?}),
            None => Value::Null,
        },
        "selection": selection,
        "delivery": delivery,
        "viewer": {
            "canReview": shown == "pending" && binding_status == "active"
                && aicos_authz::can(role, "task.write") && (mine || manager(role)),
        },
    }))
}

/// File requests the caller may see in this company (RLS), newest first.
pub(super) async fn list(ctx: &mut TenantScope, company: &str) -> Result<Vec<Value>, Problem> {
    let rows = sqlx::query(concat!(
        requests_sql!(),
        " WHERE r.company_id=$1::text::uuid
          ORDER BY (r.state='pending' AND r.expires_at > now()) DESC, r.created_at DESC, r.id LIMIT 50"
    ))
    .bind(company)
    .fetch_all(&mut *ctx.tx)
    .await?;
    rows.iter().map(|r| request_dto(r, &ctx.role)).collect()
}

async fn one(ctx: &mut TenantScope, id: &str) -> Result<Value, Problem> {
    let row = sqlx::query(concat!(requests_sql!(), " WHERE r.id=$1::text::uuid"))
        .bind(id)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    request_dto(&row, &ctx.role)
}

pub(super) async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(request): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "company.read").await?;
        let request = uuid_param("requestId", &request)?;
        let dto = one(&mut ctx, &request).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// The pinned destination of a request, read under the caller's RLS.
struct Pinned {
    company: String,
    project: String,
    bot: String,
    binding: String,
    revision: i32,
    person: String,
    chat: i64,
    external: i64,
    display: Option<String>,
    state: String,
    version: i32,
    expired: bool,
    binding_active: bool,
    binding_revision: i32,
}

async fn pinned(tx: &mut Tx, request: &str, lock: bool) -> Result<Pinned, Problem> {
    macro_rules! pinned_sql {
        () => {
            "SELECT r.company_id::text, r.project_id::text, r.bot_id::text, r.binding_id::text,
                r.binding_revision, r.user_id::text, r.chat_id, r.external_user_id, b.external_display,
                r.state, r.version, r.expires_at <= now() AS expired,
                coalesce(b.status='active', false) AS binding_active, coalesce(b.revision, 0) AS current_revision
           FROM channel_return_requests r
           LEFT JOIN channel_bindings b ON b.tenant_id=r.tenant_id AND b.id=r.binding_id
          WHERE r.id=$1::text::uuid "
        };
    }
    let sql = if lock {
        concat!(pinned_sql!(), " FOR UPDATE OF r")
    } else {
        pinned_sql!()
    };
    let row = sqlx::query(sql)
        .bind(request)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    Ok(Pinned {
        company: row.try_get(0)?,
        project: row.try_get(1)?,
        bot: row.try_get(2)?,
        binding: row.try_get(3)?,
        revision: row.try_get(4)?,
        person: row.try_get(5)?,
        chat: row.try_get(6)?,
        external: row.try_get(7)?,
        display: row.try_get(8)?,
        state: row.try_get(9)?,
        version: row.try_get(10)?,
        expired: row.try_get(11)?,
        binding_active: row.try_get(12)?,
        binding_revision: row.try_get(13)?,
    })
}

/// Whether the caller reviews this request: its bound person, or an owner or admin.
fn reviewer(ctx: &TenantScope, p: &Pinned) -> Result<(), Problem> {
    if ctx.user == p.person || manager(&ctx.role) {
        Ok(())
    } else {
        Err(Problem::Forbidden)
    }
}

/// The source as both the reviewer (now) and the bound person may disclose it; the transaction
/// returns to the reviewer afterwards.
async fn both_may_disclose(
    ctx: &mut TenantScope,
    p: &Pinned,
    artifact: &str,
) -> Result<Result<source::Source, &'static str>, Problem> {
    let Some(mine) = source::authorized(&mut ctx.tx, &p.company, &p.project, artifact).await?
    else {
        return Ok(Err("source_not_authorized"));
    };
    act_as(&mut ctx.tx, &p.person).await?;
    let person_ok = source::person_eligible(&mut ctx.tx, &ctx.tenant).await?;
    let theirs = if person_ok {
        source::authorized(&mut ctx.tx, &p.company, &p.project, artifact).await?
    } else {
        None
    };
    act_as(&mut ctx.tx, &ctx.user.clone()).await?;
    if !person_ok {
        return Ok(Err("requester_ineligible"));
    }
    match theirs {
        Some(t) if t == mine => Ok(Ok(mine)),
        _ => Ok(Err("source_not_authorized")),
    }
}

pub(super) async fn sources(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(request): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let request = uuid_param("requestId", &request)?;
        let p = pinned(&mut ctx.tx, &request, false).await?;
        reviewer(&ctx, &p)?;
        let mine = source::candidates(&mut ctx.tx, &p.company, &p.project).await?;
        act_as(&mut ctx.tx, &p.person).await?;
        let eligible = source::person_eligible(&mut ctx.tx, &ctx.tenant).await?;
        let theirs = if eligible {
            source::candidates(&mut ctx.tx, &p.company, &p.project).await?
        } else {
            Vec::new()
        };
        act_as(&mut ctx.tx, &ctx.user.clone()).await?;
        let items: Vec<Value> = mine
            .iter()
            .filter(|s| theirs.contains(s))
            .map(source::Source::dto)
            .collect();
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({"requestId": request, "items": items, "limit": source::CANDIDATES}))
                .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// Why a confirmation could not go ahead now, in the order a reviewer can act on them.
async fn blockers(
    ctx: &mut TenantScope,
    p: &Pinned,
) -> Result<
    (
        Vec<&'static str>,
        Option<(i32, i64, Option<String>)>,
        Option<Value>,
    ),
    Problem,
> {
    let mut out = Vec::new();
    if p.state != "pending" {
        out.push("request_decided");
    } else if p.expired {
        out.push("request_expired");
    }
    if !p.binding_active {
        out.push("binding_disconnected");
    } else if p.binding_revision != p.revision {
        out.push("binding_changed");
    }
    let bot: Option<(String, i32, Option<i64>, Option<String>)> = sqlx::query_as(
        "SELECT status, version, bot_user_id, bot_username FROM channel_telegram_bots WHERE id=$1::text::uuid",
    )
    .bind(&p.bot)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let bot = match bot {
        Some((status, version, Some(user), name)) if status == "verified" => {
            Some((version, user, name))
        }
        _ => {
            out.push("bot_unverified");
            None
        }
    };
    let test = probe::current_credential(&mut ctx.tx, &p.bot).await?;
    if bot.is_some() && !probe::passed_and_current(&test) {
        out.push("provider_test_required");
    }
    Ok((out, bot, test))
}

fn destination(p: &Pinned, bot: &Option<(i32, i64, Option<String>)>) -> Value {
    json!({
        "provider": "telegram",
        "botUsername": bot.as_ref().and_then(|b| b.2.clone()),
        "botUserId": bot.as_ref().map(|b| b.1),
        "botVersion": bot.as_ref().map(|b| b.0),
        "chatId": p.chat,
        "externalUserId": p.external,
        "display": p.display,
        "bindingId": p.binding,
        "bindingRevision": p.revision,
    })
}

fn artifact_query(raw: Option<String>) -> Result<String, Problem> {
    let raw = raw.unwrap_or_default();
    let mut found = None;
    for pair in raw.split('&').filter(|s| !s.is_empty()) {
        match pair.split_once('=') {
            Some(("artifactId", v)) if found.is_none() => found = Some(v.to_owned()),
            _ => {
                return Err(input::invalid(vec![issue(
                    "(query)",
                    "Only artifactId is accepted, once",
                )]));
            }
        }
    }
    found
        .as_deref()
        .and_then(parsed_uuid)
        .map(|u| u.to_string())
        .ok_or_else(|| input::invalid(vec![issue("artifactId", "Invalid UUID")]))
}

pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(request): Path<String>,
    RawQuery(query): RawQuery,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let request = uuid_param("requestId", &request)?;
        let artifact = artifact_query(query)?;
        let p = pinned(&mut ctx.tx, &request, false).await?;
        reviewer(&ctx, &p)?;
        let (mut blocked, bot, test) = blockers(&mut ctx, &p).await?;
        let src = match both_may_disclose(&mut ctx, &p, &artifact).await? {
            Ok(s) => match source::intact_bytes(&mut ctx.tx, &s.artifact, &s.sha256).await? {
                Some(_) => Some(s),
                None => {
                    blocked.push("source_digest_mismatch");
                    None
                }
            },
            Err(why) => {
                blocked.push(why);
                None
            }
        };
        let consequence = format!(
            "Telegram receives and keeps its own copy of this file in the chat with {}. Disconnecting the chat later does not remove it, and AI Company OS cannot recall it once Telegram confirms delivery. If Telegram does not answer, the file is not sent again automatically.",
            p.display.clone().unwrap_or_else(|| format!("Telegram user {}", p.external))
        );
        let dto = json!({
            "request": one(&mut ctx, &request).await?,
            "source": src.as_ref().map(source::Source::dto),
            "destination": destination(&p, &bot),
            "providerTest": test,
            "consequence": consequence,
            "blockers": blocked,
            "ready": blocked.is_empty(),
        });
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn confirm(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(request): Path<String>,
    req: Request,
) -> Response {
    confirm_inner(&app, request, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

fn closed(detail: &str) -> Problem {
    coded("channel_return_closed", detail)
}

async fn confirm_inner(app: &App, request: String, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let request = uuid_param("requestId", &request)?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let artifact = match body
        .get("artifactId")
        .and_then(Value::as_str)
        .and_then(parsed_uuid)
    {
        Some(u) => u.to_string(),
        None => {
            errors.push(issue("artifactId", "Invalid UUID"));
            String::new()
        }
    };
    let sha = body
        .get("sha256")
        .and_then(Value::as_str)
        .filter(|s| {
            s.len() == 71
                && s.starts_with("sha256:")
                && s[7..]
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .map(str::to_owned);
    if sha.is_none() {
        errors.push(issue(
            "sha256",
            "Expected the digest shown in the preview (sha256:<hex>)",
        ));
    }
    let int = |k: &str, min: i64, errors: &mut Vec<Value>| {
        let v = body
            .get(k)
            .and_then(Value::as_i64)
            .filter(|n| (min..=i64::from(i32::MAX)).contains(n));
        if v.is_none() {
            errors.push(issue(k, "Expected the value shown in the preview"));
        }
        v.unwrap_or_default() as i32
    };
    let binding_revision = int("bindingRevision", 1, &mut errors);
    let expected = int("expectedVersion", 1, &mut errors);
    input::check_keys(
        body,
        &["artifactId", "sha256", "bindingRevision", "expectedVersion"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let sha = sha.unwrap_or_default();
    let p = pinned(&mut ctx.tx, &request, true).await?;
    reviewer(&ctx, &p)?;
    // A repeated confirmation of the same selection (a lost response) answers it again.
    if p.state == "selected" {
        let same: Option<(String, String)> = sqlx::query_as(
            "SELECT artifact_id::text, sha256 FROM channel_return_selections WHERE request_id=$1::text::uuid",
        )
        .bind(&request)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        if same.as_ref() == Some(&(artifact.clone(), sha.clone())) && p.revision == binding_revision
        {
            let dto = one(&mut ctx, &request).await?;
            ctx.tx.commit().await?;
            return Ok(Entity(json!({"request": dto, "replayed": true})).into_response());
        }
        return Err(closed(
            "This file request was already decided with another file; nothing was changed.",
        ));
    }
    if p.state != "pending" {
        return Err(closed("This file request was declined; nothing was sent."));
    }
    if p.version != expected {
        return Err(Problem::PreconditionFailed(
            "The file request changed since you opened it.",
            Some(p.version),
        ));
    }
    if p.expired {
        return Err(closed(
            "This file request expired; ask again from the chat with /file.",
        ));
    }
    if !p.binding_active || p.binding_revision != p.revision || binding_revision != p.revision {
        return Err(coded(
            "channel_return_destination_changed",
            "The chat that asked is no longer connected as it was when it asked; nothing was sent.",
        ));
    }
    let (blocked, bot, _) = blockers(&mut ctx, &p).await?;
    if blocked.contains(&"bot_unverified") {
        return Err(coded(
            "channel_return_destination_changed",
            "The company's bot is no longer verified; nothing was sent.",
        ));
    }
    if blocked.contains(&"provider_test_required") {
        return Err(coded(
            "channel_provider_test_required",
            "The bot's credentials have no current passing test. An owner or admin tests them, then confirm again; nothing was sent.",
        ));
    }
    let (bot_version, bot_user, _) = bot.ok_or(Problem::Internal)?;
    let src = match both_may_disclose(&mut ctx, &p, &artifact).await? {
        Ok(s) if s.sha256 == sha => s,
        Ok(_) => {
            return Err(coded(
                "channel_return_source_ineligible",
                "That file's digest is not the one you reviewed; nothing was sent.",
            ));
        }
        Err(_) => {
            return Err(coded(
                "channel_return_source_ineligible",
                "That file cannot be returned to this chat: you or the person who asked cannot share it from this project now. Nothing was sent.",
            ));
        }
    };
    if source::intact_bytes(&mut ctx.tx, &src.artifact, &src.sha256)
        .await?
        .is_none()
    {
        return Err(coded(
            "channel_return_source_ineligible",
            "That file's stored bytes no longer match its digest; nothing was sent.",
        ));
    }
    let selection: String = sqlx::query_scalar(
        "INSERT INTO channel_return_selections (tenant_id, company_id, request_id, bot_id, bot_version,
            bot_user_id, binding_id, binding_revision, chat_id, external_user_id, artifact_id, sha256,
            mime, file_kind, file_name, size_bytes, reviewed_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7::text::uuid,$8,$9,$10,
            $11::text::uuid,$12,$13,$14,$15,$16,auth.current_user_id())
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&p.company)
    .bind(&request)
    .bind(&p.bot)
    .bind(bot_version)
    .bind(bot_user)
    .bind(&p.binding)
    .bind(p.revision)
    .bind(p.chat)
    .bind(p.external)
    .bind(&src.artifact)
    .bind(&src.sha256)
    .bind(&src.mime)
    .bind(src.file_kind())
    .bind(src.file_name())
    .bind(src.size)
    .fetch_one(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE channel_return_requests SET state='selected', version=version+1, note=NULL,
            decided_by=auth.current_user_id(), decided_at=now() WHERE id=$1::text::uuid",
    )
    .bind(&request)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "INSERT INTO channel_return_attempts (tenant_id, company_id, bot_id, binding_id, request_id,
            selection_id, chat_id)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6::text::uuid,$7)",
    )
    .bind(&ctx.tenant)
    .bind(&p.company)
    .bind(&p.bot)
    .bind(&p.binding)
    .bind(&request)
    .bind(&selection)
    .bind(p.chat)
    .execute(&mut *ctx.tx)
    .await?;
    ctx.tx.commit().await?;
    let tenant = ctx.tenant.clone();
    deliver::drain(app, &tenant, &p.bot).await;
    // The outcome as recorded now (delivered, waiting, unknown or fenced).
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let dto = one(&mut ctx, &request).await?;
    ctx.tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        Entity(json!({"request": dto, "replayed": false})),
    )
        .into_response())
}

pub(super) async fn reject(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(request): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let request = uuid_param("requestId", &request)?;
        let body = input::object(&req)?;
        let mut errors = Vec::new();
        let expected = body
            .get("expectedVersion")
            .and_then(Value::as_i64)
            .filter(|n| (1..=i64::from(i32::MAX)).contains(n));
        if expected.is_none() {
            errors.push(issue("expectedVersion", "Expected the request's current version"));
        }
        input::check_keys(body, &["expectedVersion"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let p = pinned(&mut ctx.tx, &request, true).await?;
        reviewer(&ctx, &p)?;
        let replayed = match p.state.as_str() {
            "rejected" => true,
            "selected" => {
                return Err(closed(
                    "This file request was already approved; its delivery is recorded on the request.",
                ));
            }
            _ => {
                if i64::from(p.version) != expected.unwrap_or_default() {
                    return Err(Problem::PreconditionFailed(
                        "The file request changed since you opened it.",
                        Some(p.version),
                    ));
                }
                sqlx::query(
                    "UPDATE channel_return_requests SET state='rejected', version=version+1, note=NULL,
                        decided_by=auth.current_user_id(), decided_at=now() WHERE id=$1::text::uuid",
                )
                .bind(&request)
                .execute(&mut *ctx.tx)
                .await?;
                false
            }
        };
        let dto = one(&mut ctx, &request).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"request": dto, "replayed": replayed})).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::artifact_query;

    #[test]
    fn previews_take_exactly_one_artifact() {
        let id = "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b";
        assert_eq!(
            artifact_query(Some(format!("artifactId={id}"))).ok(),
            Some(id.to_owned())
        );
        assert!(artifact_query(None).is_err());
        assert!(artifact_query(Some("artifactId=x".into())).is_err());
        assert!(artifact_query(Some(format!("artifactId={id}&artifactId={id}"))).is_err());
        assert!(artifact_query(Some(format!("artifactId={id}&url=https://x"))).is_err());
    }
}
