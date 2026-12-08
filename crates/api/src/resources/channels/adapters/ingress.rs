//! `POST /v1/channel-ingress/{provider}/{endpoint_id}` (Cowork 21): provider callbacks for the
//! six adapters. The endpoint ID is the provider account's ID.
//!
//! Live ingress is disabled: only where loopback integration targets are allowed (development
//! and test) is a callback processed at all. Then the endpoint resolves the tenant, company and
//! account (migration 0244's `auth.channel_account_endpoint_target`: the exact provider, never a
//! Telegram account), the request is authenticated with the account's own credentials, and:
//!
//! - a provider handshake (Slack URL verification, Discord PING, Lark challenge) is answered;
//! - every other authenticated event gets one content-free receipt per provider event ID
//!   (repeats change nothing) with its disposition;
//! - a fresh direct message from a person carrying a pairing code claims that account's open
//!   challenge with the verified actor and conversation. The callback acknowledgement binds
//!   nothing: the challenge waits for the person who started it to approve it in web;
//! - any other message is recorded `command_unqualified`: no adapter here runs commands until
//!   its inbound operation is qualified.
use super::{
    Inbound, Provider, Refusal, Verdict, acknowledgement, authenticate, identity, pairing_code,
    routes::resolve,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId, parsed_uuid},
    request::RawWebhookBody,
    resources::{channels::bindings::coded, pool, service_scope},
};
use axum::{
    extract::{ConnectInfo, Extension, Path, Request, State},
    response::{IntoResponse, Response},
};
use std::net::SocketAddr;

pub(super) async fn receive(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path((provider, endpoint)): Path<(String, String)>,
    req: Request,
) -> Response {
    accept(&app, peer, &provider, &endpoint, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

fn unavailable() -> Problem {
    coded(
        "channel_adapter_unavailable",
        "This channel adapter is not qualified, so its provider callbacks are not accepted here.",
    )
}

async fn accept(
    app: &App,
    peer: SocketAddr,
    provider: &str,
    endpoint: &str,
    req: Request,
) -> Result<Response, Problem> {
    let provider = Provider::parse(provider).ok_or(Problem::Missing)?;
    if provider == Provider::Wechat {
        return Err(coded(
            "channel_provider_not_permitted",
            "Personal WeChat has no permitted integration.",
        ));
    }
    if !app.loopback_integrations {
        return Err(unavailable());
    }
    pool::consume(
        &app.signal_webhook_limit,
        &format!("channel:{}:{}", provider.as_str(), peer.ip()),
    )?;
    let endpoint = parsed_uuid(endpoint)
        .map(|u| u.to_string())
        .ok_or(Problem::WebhookUnauthorized)?;
    let (parts, _) = req.into_parts();
    let raw = parts
        .extensions
        .get::<RawWebhookBody>()
        .map(|b| b.0.clone())
        .ok_or(Problem::WebhookUnauthorized)?;
    let mut tx = app.db.begin().await?;
    let target = identity::endpoint_target(&mut tx, provider, &endpoint)
        .await?
        .ok_or(Problem::WebhookUnauthorized)?;
    let mut ctx = service_scope(tx, target.tenant.clone()).await?;
    let creds = resolve(app, &mut ctx, &target.company, provider, &target.refs)
        .await?
        .ok_or(Problem::WebhookUnauthorized)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| Problem::Internal)?
        .as_secs() as i64;
    let verdict = authenticate(
        provider,
        &parts.headers,
        parts.uri.query(),
        &raw,
        &creds,
        now,
    );
    drop(creds);
    // An unverified account has no identity to bind conversations to.
    let verdict = match verdict {
        Err(Refusal::Unauthenticated) => return Err(Problem::WebhookUnauthorized),
        _ if !target.verified => return Err(Problem::WebhookUnauthorized),
        Err(Refusal::Malformed) => {
            return Err(Problem::InvalidDetail(
                "The body is not an event this adapter reads.",
            ));
        }
        Err(Refusal::Unsupported(why)) => {
            return Err(coded(
                "channel_operation_unsupported",
                &format!("This adapter cannot read that callback at this build ({why})."),
            ));
        }
        Ok(v) => v,
    };
    let (event, message) = match verdict {
        Verdict::Handshake(body) => {
            ctx.tx.commit().await?;
            return Ok(Entity(body).into_response());
        }
        Verdict::Other(id) => (id, None),
        Verdict::Message(m) => (m.event_id.clone(), Some(m)),
    };
    // One delivery of an event at a time; a repeat after it committed changes nothing.
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('channel_event:' || $1 || ':' || $2, 0))",
    )
    .bind(&target.account)
    .bind(&event)
    .execute(&mut *ctx.tx)
    .await?;
    if identity::received(&mut ctx.tx, &target.account, &event).await? {
        ctx.tx.commit().await?;
        return Ok(Entity(acknowledgement(provider, "Already received.")).into_response());
    }
    let (disposition, notice, refs) = match &message {
        None => ("ignored", "", None),
        Some(m) => {
            let (disposition, notice) = judge(provider, &target, m, now);
            let refs = if disposition == "wrong_account" {
                None
            } else {
                Some((
                    identity::external_ref(
                        &mut ctx.tx,
                        &target.company,
                        &target.account,
                        "actor",
                        &m.actor,
                    )
                    .await?,
                    identity::external_ref(
                        &mut ctx.tx,
                        &target.company,
                        &target.account,
                        "conversation",
                        &m.conversation,
                    )
                    .await?,
                ))
            };
            (disposition, notice, refs)
        }
    };
    let mut disposition = disposition;
    let mut notice = notice;
    if disposition == "pairing" {
        let (Some(m), Some((actor, conversation))) = (&message, &refs) else {
            return Err(Problem::Internal);
        };
        let code = m.text.as_deref().and_then(pairing_code).unwrap_or_default();
        let hash = hex::encode(ring::digest::digest(&ring::digest::SHA256, code.as_bytes()));
        let claimed = identity::claim(
            &mut ctx.tx,
            provider,
            &target.account,
            &hash,
            actor,
            conversation,
            None,
        )
        .await?;
        (disposition, notice) = match claimed {
            Some(_) => (
                "claimed",
                "Code accepted. Confirm this conversation in AI Company OS to finish pairing.",
            ),
            None => (
                "unknown_code",
                "That code is not open. Create a new one in AI Company OS.",
            ),
        };
    }
    identity::receipt(
        &mut ctx.tx,
        &target.tenant,
        &target.company,
        &target.account,
        &event,
        refs.as_ref().map(|r| r.0.as_str()),
        refs.as_ref().map(|r| r.1.as_str()),
        disposition,
    )
    .await?;
    ctx.tx.commit().await?;
    Ok(Entity(acknowledgement(provider, notice)).into_response())
}

/// `GET /v1/channel-ingress/wecom/{endpoint_id}` (Cowork 21b, ADR-0248): WeCom's URL
/// verification handshake. The signed, fresh `echostr` is decrypted with the account's own
/// `EncodingAESKey`, must be encrypted for its corporation, and is answered as plain text.
/// Nothing is recorded. Other providers verify by `POST` and have no `GET` here.
pub(super) async fn verify(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path((provider, endpoint)): Path<(String, String)>,
    req: Request,
) -> Response {
    verify_inner(&app, peer, &provider, &endpoint, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn verify_inner(
    app: &App,
    peer: SocketAddr,
    provider: &str,
    endpoint: &str,
    req: Request,
) -> Result<Response, Problem> {
    if Provider::parse(provider) != Some(Provider::Wecom) {
        return Err(Problem::Missing);
    }
    if !app.loopback_integrations {
        return Err(unavailable());
    }
    pool::consume(
        &app.signal_webhook_limit,
        &format!("channel:wecom:{}", peer.ip()),
    )?;
    let endpoint = parsed_uuid(endpoint)
        .map(|u| u.to_string())
        .ok_or(Problem::WebhookUnauthorized)?;
    let mut tx = app.db.begin().await?;
    let target = identity::endpoint_target(&mut tx, Provider::Wecom, &endpoint)
        .await?
        .ok_or(Problem::WebhookUnauthorized)?;
    let mut ctx = service_scope(tx, target.tenant.clone()).await?;
    let creds = resolve(
        app,
        &mut ctx,
        &target.company,
        Provider::Wecom,
        &target.refs,
    )
    .await?
    .ok_or(Problem::WebhookUnauthorized)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| Problem::Internal)?
        .as_secs() as i64;
    let echo = super::wecom::verify_url(req.uri().query(), &creds, now);
    drop(creds);
    let echo = match echo {
        Err(Refusal::Unauthenticated) => return Err(Problem::WebhookUnauthorized),
        _ if !target.verified => return Err(Problem::WebhookUnauthorized),
        Err(_) => {
            return Err(Problem::InvalidDetail(
                "The verification request is not one this adapter reads.",
            ));
        }
        Ok(e) => e,
    };
    ctx.tx.commit().await?;
    Ok((
        [(
            axum::http::header::CONTENT_TYPE,
            "text/plain; charset=utf-8",
        )],
        echo,
    )
        .into_response())
}

/// The disposition of one authenticated message, before any effect.
fn judge(
    provider: Provider,
    target: &identity::Target,
    m: &Inbound,
    now: i64,
) -> (&'static str, &'static str) {
    // Lark states its tenant key and DingTalk its corp ID, neither of which is the stored app
    // ID. Slack's workspace, Discord's application and WeCom's `{corp}/{agent}` (ADR-0248) are
    // compared with the verified account (Cowork 21b).
    if matches!(
        provider,
        Provider::Slack | Provider::Discord | Provider::Wecom
    ) && let (Some(stated), Some(stored)) = (&m.account, &target.external)
        && stated != stored
    {
        return ("wrong_account", "");
    }
    if m.at.is_some_and(|t| !super::fresh(t, now)) {
        return ("stale", "");
    }
    if m.from_bot {
        return ("from_bot", "");
    }
    if !m.direct {
        return (
            "not_direct",
            "Pair from a direct message with the app, not a shared channel.",
        );
    }
    if m.text.as_deref().and_then(pairing_code).is_some() {
        return ("pairing", "");
    }
    (
        "command_unqualified",
        "This channel is not available for commands yet. Use AI Company OS on the web.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(external: Option<&str>) -> identity::Target {
        identity::Target {
            tenant: "t".into(),
            company: "c".into(),
            account: "a".into(),
            external: external.map(str::to_owned),
            refs: vec![],
            verified: true,
        }
    }

    fn msg(text: &str) -> Inbound {
        Inbound {
            event_id: "e".into(),
            account: Some("T1".into()),
            actor: "U1".into(),
            conversation: "D1".into(),
            direct: true,
            from_bot: false,
            text: Some(text.into()),
            at: Some(1000),
        }
    }

    #[test]
    fn messages_are_judged_before_any_effect() {
        let code = "abcdefghijklmnopqrstuvwxyzAB-_01";
        let t = target(Some("T1"));
        assert_eq!(judge(Provider::Slack, &t, &msg(code), 1000).0, "pairing");
        assert_eq!(
            judge(Provider::Slack, &t, &msg("/status"), 1000).0,
            "command_unqualified"
        );
        assert_eq!(
            judge(Provider::Slack, &target(Some("T2")), &msg(code), 1000).0,
            "wrong_account"
        );
        assert_eq!(judge(Provider::Slack, &t, &msg(code), 2000).0, "stale");
        let mut shared = msg(code);
        shared.direct = false;
        assert_eq!(judge(Provider::Slack, &t, &shared, 1000).0, "not_direct");
        let mut bot = msg(code);
        bot.from_bot = true;
        assert_eq!(judge(Provider::Discord, &t, &bot, 1000).0, "from_bot");
    }
}
