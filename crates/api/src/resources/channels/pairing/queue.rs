//! The pairing queue (ADR-0232 addendum).
//!
//! `GET /v1/companies/{id}/channels/pairing`: the bot as tested, the latest provider test per
//! operation, pairing requests (pending, awaiting approval, expired, rejected, approved) and file
//! requests, as the caller may see them: a person sees their own; owners and admins the company's.
//!
//! `POST /v1/channel-pairings/{challenge}/approve`: the person who started the pairing confirms the
//! exact Telegram user and chat that claimed it (Cowork 20's same-person confirmation). Repeating
//! an approval that already bound that identity answers the binding again (a lost response), and
//! nothing is sent twice. `POST …/reject`: its person or an owner/admin closes an open request.
use super::{TenantScope, coded, input, manager, probe, returns, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{channels::bindings, ensure_company},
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

async fn view(app: &App, ctx: &mut TenantScope, company: &str) -> Result<Value, Problem> {
    let bot = sqlx::query(concat!(
        "SELECT id::text, status, version, bot_user_id, bot_username, ",
        iso!("backoff_until"),
        " AS backoff_until, coalesce(backoff_until > now(), false) AS backing_off
           FROM channel_telegram_bots WHERE company_id=$1::text::uuid"
    ))
    .bind(company)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let bot_dto = bot
        .as_ref()
        .map(|r| -> Result<Value, Problem> {
            Ok(json!({
                "id": r.try_get::<&str,_>("id")?,
                "status": r.try_get::<&str,_>("status")?,
                "version": r.try_get::<i32,_>("version")?,
                "botUserId": r.try_get::<Option<i64>,_>("bot_user_id")?,
                "username": r.try_get::<Option<&str>,_>("bot_username")?,
                "backoffUntil": if r.try_get::<bool,_>("backing_off")? {
                    json!(r.try_get::<Option<&str>,_>("backoff_until")?)
                } else { Value::Null },
            }))
        })
        .transpose()?;
    let tests = match &bot {
        Some(r) => probe::latest(&mut ctx.tx, r.try_get("id")?).await?,
        None => Vec::new(),
    };
    let pairings = pairings(ctx, company, None).await?;
    let returns = returns::list(ctx, company).await?;
    let own: Option<String> = sqlx::query_scalar(
        "SELECT b.id::text FROM channel_bindings b WHERE b.company_id=$1::text::uuid
            AND b.user_id=auth.current_user_id() AND b.status='active'",
    )
    .bind(company)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let writes = aicos_authz::can(&ctx.role, "task.write");
    Ok(json!({
        "companyId": company,
        "adapter": {
            "provider": "telegram",
            "qualification": "not_yet_qualified",
            "available": super::telegram::adapter(app).is_some(),
        },
        "bot": bot_dto,
        "tests": tests,
        "pairings": pairings,
        "returns": returns,
        "viewer": {
            "canTestCredentials": aicos_authz::can(&ctx.role, "integration.manage"),
            "ownBindingId": if writes { json!(own) } else { Value::Null },
            "canReview": writes,
            "seesAll": manager(&ctx.role),
        },
    }))
}

const PAIRINGS: &str = concat!(
    r#"SELECT c.id::text AS id, c.user_id::text AS user_id,
       (SELECT d.display_name FROM auth.tenant_members() d WHERE d.user_id=c.user_id) AS person_name,
       c.user_id = auth.current_user_id() AS mine, c.project_id::text AS project_id,
       p.name AS project_name, c.commands, c.state, c.expires_at <= now() AS expired, "#,
    iso!("c.expires_at"),
    " AS expires_at, ",
    iso!("c.created_at"),
    r#" AS created_at, c.external_user_id, c.chat_id, c.external_display, "#,
    iso!("c.claimed_at"),
    r#" AS claimed_at,
       (SELECT b.id::text FROM channel_bindings b WHERE b.tenant_id=c.tenant_id AND b.challenge_id=c.id) AS binding_id,
       dec.decision, dec.decided_at, dec.decided_by, dec.decided_by_name, dec.binding_revision
  FROM channel_binding_challenges c
  LEFT JOIN projects p ON p.tenant_id=c.tenant_id AND p.id=c.project_id
  LEFT JOIN LATERAL (
    SELECT d.decision, "#,
    iso!("d.decided_at"),
    r#" AS decided_at, d.decided_by::text AS decided_by,
           (SELECT m.display_name FROM auth.tenant_members() m WHERE m.user_id=d.decided_by) AS decided_by_name,
           d.binding_revision
      FROM channel_pairing_decisions d WHERE d.tenant_id=c.tenant_id AND d.challenge_id=c.id
     ORDER BY d.decided_at DESC, d.id DESC LIMIT 1) dec ON true
 WHERE c.company_id=$1::text::uuid AND ($2::text IS NULL OR c.id=$2::text::uuid)
   AND c.state <> 'superseded' AND c.created_at > now() - interval '30 days'
 ORDER BY (c.state IN ('pending','claimed') AND c.expires_at > now()) DESC, c.created_at DESC, c.id
 LIMIT 50"#
);

/// Pairing requests the caller may see (RLS: their own; owners and admins: the company's).
async fn pairings(
    ctx: &mut TenantScope,
    company: &str,
    id: Option<&str>,
) -> Result<Vec<Value>, Problem> {
    let rows = sqlx::query(PAIRINGS)
        .bind(company)
        .bind(id)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let writes = aicos_authz::can(&ctx.role, "task.write");
    rows.iter()
        .map(|r| {
            let state: &str = r.try_get("state")?;
            let expired: bool = r.try_get("expired")?;
            let mine: bool = r.try_get("mine")?;
            let open = matches!(state, "pending" | "claimed") && !expired;
            let shown = if matches!(state, "pending" | "claimed") && expired {
                "expired"
            } else {
                state
            };
            let claimed = match (
                r.try_get::<Option<i64>, _>("external_user_id")?,
                r.try_get::<Option<i64>, _>("chat_id")?,
                r.try_get::<Option<&str>, _>("claimed_at")?,
            ) {
                (Some(user), Some(chat), Some(at)) => json!({
                    "externalUserId": user, "chatId": chat,
                    "display": r.try_get::<Option<&str>,_>("external_display")?, "claimedAt": at,
                }),
                _ => Value::Null,
            };
            let decision = match r.try_get::<Option<&str>, _>("decision")? {
                Some(d) => json!({
                    "decision": d,
                    "decidedAt": r.try_get::<Option<&str>,_>("decided_at")?,
                    "decidedBy": {"id": r.try_get::<Option<&str>,_>("decided_by")?,
                                  "displayName": r.try_get::<Option<&str>,_>("decided_by_name")?},
                    "bindingRevision": r.try_get::<Option<i32>,_>("binding_revision")?,
                }),
                None => Value::Null,
            };
            Ok(json!({
                "id": r.try_get::<&str,_>("id")?,
                "provider": "telegram",
                "state": shown,
                "requester": {"id": r.try_get::<&str,_>("user_id")?,
                              "displayName": r.try_get::<Option<&str>,_>("person_name")?,
                              "isYou": mine},
                "projectId": r.try_get::<&str,_>("project_id")?,
                "projectName": r.try_get::<Option<&str>,_>("project_name")?,
                "commands": r.try_get::<Vec<String>,_>("commands")?,
                "createdAt": r.try_get::<&str,_>("created_at")?,
                "expiresAt": r.try_get::<&str,_>("expires_at")?,
                "claimed": claimed,
                "bindingId": r.try_get::<Option<&str>,_>("binding_id")?,
                "decision": decision,
                "viewer": {
                    "canApprove": writes && mine && open && state == "claimed",
                    "canReject": writes && open && (mine || manager(&ctx.role)),
                },
            }))
        })
        .collect()
}

pub(super) async fn approve(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(challenge): Path<String>,
    req: Request,
) -> Response {
    approve_inner(&app, challenge, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn approve_inner(app: &App, challenge: String, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param("challengeId", &challenge)?;
    let (user, chat, exact) = {
        let body = input::object(&req)?;
        (
            body.get("externalUserId").and_then(Value::as_i64),
            body.get("chatId").and_then(Value::as_i64),
            body.len() == 2,
        )
    };
    // A repeated approval of the identity this person already bound answers that binding again.
    let replay: Option<String> = match (user, chat) {
        (Some(user), Some(chat)) => {
            sqlx::query_scalar(
                "SELECT b.id::text FROM channel_binding_challenges c
               JOIN channel_bindings b ON b.tenant_id=c.tenant_id AND b.challenge_id=c.id
              WHERE c.id=$1::text::uuid AND c.user_id=auth.current_user_id() AND c.state='confirmed'
                AND b.external_user_id=$2 AND b.chat_id=$3",
            )
            .bind(&key)
            .bind(user)
            .bind(chat)
            .fetch_optional(&mut *ctx.tx)
            .await?
        }
        _ => None,
    };
    if let Some(binding) = replay
        && exact
    {
        let dto = bindings::bindings(&mut ctx.tx, &ctx.role, None, Some(&binding))
            .await?
            .pop()
            .ok_or(Problem::Internal)?;
        ctx.tx.commit().await?;
        return Ok(Entity(dto).into_response());
    }
    drop(ctx);
    bindings::challenge::confirm_inner(app, challenge, req).await
}

pub(super) async fn reject(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(challenge): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "task.write").await?;
        let challenge = uuid_param("challengeId", &challenge)?;
        let body = input::object(&req)?;
        let mut errors = Vec::new();
        input::check_keys(body, &[], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        // RLS: the person's own request, or any of the company's for an owner or admin.
        let (company, state): (String, String) = sqlx::query_as(
            "SELECT company_id::text, state FROM channel_binding_challenges
              WHERE id=$1::text::uuid FOR UPDATE",
        )
        .bind(&challenge)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        let replayed = match state.as_str() {
            "rejected" => true,
            "pending" | "claimed" => {
                sqlx::query(
                    "UPDATE channel_binding_challenges SET state='rejected', code_hash=NULL
                      WHERE id=$1::text::uuid",
                )
                .bind(&challenge)
                .execute(&mut *ctx.tx)
                .await?;
                false
            }
            _ => {
                return Err(coded(
                    "channel_challenge_closed",
                    "This pairing request was already approved or replaced; nothing was changed. Remove an approved chat by disconnecting it.",
                ));
            }
        };
        let pairing = pairings(&mut ctx, &company, Some(&challenge))
            .await?
            .pop()
            .ok_or(Problem::Missing)?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"pairing": pairing, "replayed": replayed})).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
