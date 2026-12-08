//! ADR-0232 (Cowork 20): bind one remote chat (Telegram) to one verified person, conversation,
//! company, project and command scope.
//!
//! A signed-in person starts a one-use chat binding challenge in web; the provider callback
//! (`/start <code>` in a private chat with the company's verified bot) claims it with the external
//! user and chat it came from; the same person confirms that identity in web before it expires.
//! Every inbound update is authenticated with the webhook secret, deduplicated on its provider
//! update id and checked for freshness; commands are evaluated as the bound person (membership,
//! role, project and allowed commands rechecked at ingress), and queued sends are rechecked when
//! they are claimed. `/status` reads what the person may read; `/draft` only prepares editable
//! work for the governed composer: approval, launch and spend stay authenticated web actions.
//! A separate web sign-in handoff carries a short-lived opaque nonce and an approved local
//! return path; it grants nothing by itself.
/// ISO-8601 UTC text of a timestamp column, as a static SQL fragment.
macro_rules! iso {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}

/// One challenge as `challenge_dto` reads it; callers append the WHERE clause.
macro_rules! challenge_sql {
    () => {
        concat!(
    r#"SELECT c.id::text, c.project_id::text, c.commands, c.state, c.external_user_id, c.chat_id,
       c.external_display, c.expires_at <= now() AS expired, "#,
    iso!("c.expires_at"),
    " AS expires_at, ",
    iso!("c.claimed_at"),
    r#" AS claimed_at,
       (SELECT b.id::text FROM channel_bindings b WHERE b.tenant_id=c.tenant_id AND b.challenge_id=c.id) AS binding_id
  FROM channel_binding_challenges c"#
        )
    };
}

pub(in crate::resources::channels) mod challenge;
mod delivery;
mod ingress;
mod manage;
mod setup;
pub(in crate::resources::channels) mod telegram;

use super::super::{TenantScope, Tx, input, scope, service_scope, uuid_param};
use crate::{App, http::Problem};
use axum::{
    Router,
    routing::{get, post},
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/channels/telegram",
            get(setup::overview).put(setup::configure),
        )
        .route(
            "/v1/companies/{company_id}/channels/telegram/challenges",
            post(challenge::create),
        )
        .route(
            "/v1/companies/{company_id}/channels/telegram/deliveries/retry",
            post(delivery::retry),
        )
        .route(
            "/v1/companies/{company_id}/channels/{provider}/deliveries/retry",
            post(delivery::retry_provider),
        )
        .route(
            "/v1/companies/{company_id}/channels/handoffs",
            post(manage::handoff),
        )
        .route("/v1/channel-challenges/{challenge_id}", get(challenge::read))
        .route(
            "/v1/channel-challenges/{challenge_id}/confirm",
            post(challenge::confirm),
        )
        .route(
            "/v1/channel-bindings/{binding_id}/disconnect",
            post(manage::disconnect),
        )
        .route(
            "/v1/channel-bindings/{binding_id}/deliveries",
            get(delivery::list),
        )
        .route("/v1/channel-drafts/{draft_id}", get(manage::draft))
        .route("/v1/channel-handoffs/redeem", post(manage::redeem))
        .route("/webhooks/telegram/{endpoint_id}", post(ingress::receive))
}

/// Minutes a chat binding challenge stays open (to be claimed and then confirmed).
const CHALLENGE_MINUTES: i32 = 10;
/// Seconds a web sign-in handoff stays redeemable.
const HANDOFF_SECONDS: i32 = 120;
/// Longest draft a chat may prepare (the composer's intent limit).
const DRAFT_MAX: usize = 4000;
/// Commands a binding may allow.
const COMMANDS: [&str; 3] = ["status", "draft", "file"];

pub(in crate::resources::channels) fn coded(code: &'static str, detail: &str) -> Problem {
    Problem::CodedConflict(code, detail.to_owned(), None)
}

fn sha256_hex(s: &str) -> String {
    hex::encode(ring::digest::digest(&ring::digest::SHA256, s.as_bytes()))
}

/// `n` random bytes as unpadded base64url (the alphabet Telegram's `start` parameter accepts).
pub(in crate::resources::channels) fn random_token(n: usize) -> Result<String, Problem> {
    use base64::Engine;
    use ring::rand::SecureRandom;
    let mut bytes = vec![0u8; n];
    ring::rand::SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| Problem::Internal)?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

/// Constant-time equality of two secrets (compared as SHA-256 digests).
fn same_secret(a: &[u8], b: &[u8]) -> bool {
    let (x, y) = (
        ring::digest::digest(&ring::digest::SHA256, a),
        ring::digest::digest(&ring::digest::SHA256, b),
    );
    x.as_ref()
        .iter()
        .zip(y.as_ref())
        .fold(0u8, |acc, (p, q)| acc | (p ^ q))
        == 0
}

/// The web origin record links in chat messages point at.
pub(in crate::resources::channels) fn web_base() -> String {
    std::env::var("APP_BASE_URL")
        .ok()
        .and_then(|s| url::Url::parse(s.trim()).ok())
        .filter(|u| matches!(u.scheme(), "http" | "https") && u.query().is_none())
        .map(|u| u.as_str().trim_end_matches('/').to_owned())
        .unwrap_or_else(|| "http://localhost:3000".into())
}

/// Whether the caller's role manages the company's channels (owner or admin).
pub(in crate::resources::channels) fn manager(role: &str) -> bool {
    matches!(role, "owner" | "admin")
}

/// The caller's current membership revision, when they may bind (owner, admin or member).
async fn membership_version(tx: &mut Tx) -> Result<Option<i32>, Problem> {
    Ok(sqlx::query_scalar(
        "SELECT version FROM memberships WHERE user_id=auth.current_user_id() AND state='active'
            AND role IN ('owner','admin','member')",
    )
    .fetch_optional(&mut **tx)
    .await?)
}

const BINDINGS: &str = concat!(
    r#"SELECT b.id::text, b.company_id::text, b.project_id::text, p.name AS project_name,
       b.user_id::text, (SELECT d.display_name FROM auth.tenant_members() d WHERE d.user_id=b.user_id) AS person_name,
       b.external_user_id, b.chat_id, b.external_display, b.commands, b.status, b.revision,
       b.provider, b.account_id::text AS account_id, b.actor_ref_id::text AS actor_ref,
       b.conversation_ref_id::text AS conversation_ref, xa.external_id AS actor_external,
       xc.external_id AS conversation_external, "#,
    iso!("b.created_at"),
    " AS created_at, ",
    iso!("b.disconnected_at"),
    r#" AS disconnected_at,
       b.user_id = auth.current_user_id() AS mine,
       coalesce(n.delivered,0) AS delivered, coalesce(n.pending,0) AS pending,
       coalesce(n.unknown,0) AS unknown, coalesce(n.rejected,0) AS rejected,
       coalesce(n.fenced,0) AS fenced, coalesce(n.in_flight,0) AS in_flight
  FROM channel_bindings b
  LEFT JOIN projects p ON p.tenant_id=b.tenant_id AND p.id=b.project_id
  LEFT JOIN channel_external_ids xa ON xa.tenant_id=b.tenant_id AND xa.id=b.actor_ref_id
  LEFT JOIN channel_external_ids xc ON xc.tenant_id=b.tenant_id AND xc.id=b.conversation_ref_id
  LEFT JOIN LATERAL (
    SELECT count(*) FILTER (WHERE a.state='delivered') AS delivered,
           count(*) FILTER (WHERE a.state IN ('queued','sending')) AS pending,
           count(*) FILTER (WHERE a.state='unknown') AS unknown,
           count(*) FILTER (WHERE a.state='rejected') AS rejected,
           count(*) FILTER (WHERE a.state='fenced') AS fenced,
           count(*) FILTER (WHERE a.in_flight_at_disconnect) AS in_flight
      FROM channel_outbound_attempts a WHERE a.tenant_id=b.tenant_id AND a.binding_id=b.id) n ON true
 WHERE ($1::text IS NULL OR b.company_id=$1::text::uuid) AND ($2::text IS NULL OR b.id=$2::text::uuid)
   AND ($3::text IS NULL OR b.provider=$3) AND ($4::text IS NULL OR b.account_id=$4::text::uuid)
 ORDER BY (b.status='active') DESC, b.created_at DESC, b.id
 LIMIT 100"#
);

/// Which bindings a listing reads.
#[derive(Default, Clone, Copy)]
pub(in crate::resources::channels) struct Filter<'a> {
    pub company: Option<&'a str>,
    pub id: Option<&'a str>,
    pub provider: Option<&'a str>,
    pub account: Option<&'a str>,
}

/// Bindings the caller may see (their own; owners and admins: the company's), as DTOs: a Telegram
/// binding keeps its numeric shape, any other provider's names its account and opaque identity.
pub(in crate::resources::channels) async fn bindings(
    tx: &mut Tx,
    role: &str,
    company: Option<&str>,
    id: Option<&str>,
) -> Result<Vec<Value>, Problem> {
    bindings_where(
        tx,
        role,
        Filter {
            company,
            id,
            ..Filter::default()
        },
    )
    .await
}

pub(in crate::resources::channels) async fn bindings_where(
    tx: &mut Tx,
    role: &str,
    f: Filter<'_>,
) -> Result<Vec<Value>, Problem> {
    let rows = sqlx::query(BINDINGS)
        .bind(f.company)
        .bind(f.id)
        .bind(f.provider)
        .bind(f.account)
        .fetch_all(&mut **tx)
        .await?;
    rows.iter()
        .map(|r| {
            let mine: bool = r.try_get("mine")?;
            let active = r.try_get::<&str, _>("status")? == "active";
            let n = |k: &str| -> Result<i64, Problem> { Ok(r.try_get::<i64, _>(k)?) };
            let provider: &str = r.try_get("provider")?;
            let mut dto = json!({
                "id": r.try_get::<&str,_>("id")?,
                "provider": provider,
                "companyId": r.try_get::<&str,_>("company_id")?,
                "projectId": r.try_get::<&str,_>("project_id")?,
                "projectName": r.try_get::<Option<&str>,_>("project_name")?,
                "person": {"id": r.try_get::<&str,_>("user_id")?, "displayName": r.try_get::<Option<&str>,_>("person_name")?},
                "commands": r.try_get::<Vec<String>,_>("commands")?,
                "status": r.try_get::<&str,_>("status")?,
                "revision": r.try_get::<i32,_>("revision")?,
                "createdAt": r.try_get::<&str,_>("created_at")?,
                "disconnectedAt": r.try_get::<Option<&str>,_>("disconnected_at")?,
                "deliveries": {
                    "delivered": n("delivered")?, "pending": n("pending")?, "unknown": n("unknown")?,
                    "rejected": n("rejected")?, "fenced": n("fenced")?, "inFlightAtDisconnect": n("in_flight")?,
                },
                "viewer": {
                    "isPerson": mine,
                    "canDisconnect": active && (mine || manager(role)) && aicos_authz::can(role, "task.write"),
                },
            });
            dto["external"] = if provider == "telegram" {
                json!({
                    "userId": r.try_get::<i64,_>("external_user_id")?,
                    "chatId": r.try_get::<i64,_>("chat_id")?,
                    "display": r.try_get::<Option<&str>,_>("external_display")?,
                })
            } else {
                dto["accountId"] = json!(r.try_get::<&str, _>("account_id")?);
                json!({
                    "actorRef": r.try_get::<&str,_>("actor_ref")?,
                    "conversationRef": r.try_get::<&str,_>("conversation_ref")?,
                    "actorId": r.try_get::<Option<&str>,_>("actor_external")?,
                    "conversationId": r.try_get::<Option<&str>,_>("conversation_external")?,
                    "display": r.try_get::<Option<&str>,_>("external_display")?,
                })
            };
            Ok(dto)
        })
        .collect()
}

/// One challenge row as a DTO; an open challenge past its expiry reads `expired`.
fn challenge_dto(r: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    let state: &str = r.try_get("state")?;
    let expired: bool = r.try_get("expired")?;
    let shown = if expired && matches!(state, "pending" | "claimed") {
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
            "externalUserId": user,
            "chatId": chat,
            "display": r.try_get::<Option<&str>,_>("external_display")?,
            "claimedAt": at,
        }),
        _ => Value::Null,
    };
    Ok(json!({
        "id": r.try_get::<&str,_>("id")?,
        "purpose": "chat_binding",
        "projectId": r.try_get::<&str,_>("project_id")?,
        "commands": r.try_get::<Vec<String>,_>("commands")?,
        "state": shown,
        "expiresAt": r.try_get::<&str,_>("expires_at")?,
        "claimed": claimed,
        "bindingId": r.try_get::<Option<&str>,_>("binding_id")?,
    }))
}

/// Queue one outbound text (as the tenant's service principal). The text is cleared once the
/// attempt finishes.
#[allow(clippy::too_many_arguments)]
pub(in crate::resources::channels) async fn enqueue(
    tx: &mut Tx,
    tenant: &str,
    company: &str,
    bot: &str,
    binding: Option<&str>,
    challenge: Option<&str>,
    chat: i64,
    purpose: &str,
    body: &str,
    record_path: Option<&str>,
) -> Result<(), Problem> {
    let body: String = body.chars().take(4096).collect();
    sqlx::query(
        "INSERT INTO channel_outbound_attempts (tenant_id, company_id, bot_id, binding_id, challenge_id,
            chat_id, purpose, body, record_path)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,$7,$8,$9)",
    )
    .bind(tenant)
    .bind(company)
    .bind(bot)
    .bind(binding)
    .bind(challenge)
    .bind(chat)
    .bind(purpose)
    .bind(body)
    .bind(record_path)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_url_safe_and_unpadded() {
        let t = random_token(24).ok().unwrap();
        assert_eq!(t.len(), 32);
        assert!(
            t.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        );
        assert_ne!(t, random_token(24).ok().unwrap());
    }

    #[test]
    fn secrets_compare_by_value() {
        assert!(same_secret(b"abc", b"abc"));
        assert!(!same_secret(b"abc", b"abd"));
        assert!(!same_secret(b"abc", b""));
    }

    #[test]
    fn only_owners_and_admins_manage() {
        assert!(manager("owner") && manager("admin"));
        assert!(!manager("member") && !manager("auditor") && !manager("service"));
    }

    #[test]
    fn hashes_are_hex() {
        assert_eq!(sha256_hex("x").len(), 64);
    }
}
