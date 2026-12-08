//! Cowork 21 (ADR-0232, docs/design/cowork/BATCH6.md §21): six further channel adapters — Slack,
//! Discord, corporate WeCom, Lark/Feishu, DingTalk and personal WeChat — each qualified per
//! operation, never as a whole provider.
//!
//! **No adapter here is qualified.** Every qualification record reads `not_run`, `unsupported` or
//! `blocked`, and nothing is enabled for live use. Like the Telegram adapter, outbound calls reach
//! only a loopback stand-in (`<PROVIDER>_API_URL`, development and test only); provider hosts are
//! never contacted. Inbound callbacks are authenticated with the provider's own scheme (Slack
//! signing secret, Discord Ed25519 key, Lark verification token, DingTalk HMAC, WeCom message
//! signature) and only processed where loopback integration targets are allowed.
//!
//! Persistence goes through [`identity::TransportIdentity`], the narrow interface this slice needs
//! from the provider-scoped transport-identity section of migration 0235 (slice 12c). Until that
//! schema is installed the routes answer `channel_identity_schema_pending` and change nothing.
//!
//! Leaf layout: provider modules hold only pure request building, response classification,
//! signature verification and payload parsing; this module holds the shared vocabulary, the
//! qualification registry and the stand-in HTTP executor; `routes` and `ingress` hold handlers.
pub(in crate::resources::channels) mod dingtalk;
pub(in crate::resources::channels) mod discord;
pub(in crate::resources::channels) mod identity;
mod ingress;
pub(in crate::resources::channels) mod lark;
pub(in crate::resources::channels) mod pairing;
pub(in crate::resources::channels) mod qualification;
pub(in crate::resources::channels) mod routes;
pub(in crate::resources::channels) mod slack;
pub(in crate::resources::channels) mod wechat;
pub(in crate::resources::channels) mod wecom;

use crate::App;
use axum::{
    Router,
    http::HeaderMap,
    routing::{get, post},
};
use serde_json::{Value, json};
use std::time::Duration;

pub fn router() -> Router<App> {
    // Static Telegram routes (bindings, pairing) take precedence over `{provider}`.
    Router::new()
        .route(
            "/v1/companies/{company_id}/channels/{provider}",
            get(routes::overview).put(routes::configure),
        )
        .route(
            "/v1/companies/{company_id}/channels/{provider}/challenges",
            post(routes::challenge),
        )
        .route(
            "/v1/companies/{company_id}/channels/{provider}/tests",
            post(routes::test),
        )
        .route(
            "/v1/channel-ingress/{provider}/{endpoint_id}",
            post(ingress::receive).get(ingress::verify),
        )
}

/// The adapter build every observation is bound to.
pub(in crate::resources::channels) const ADAPTER_BUILD: &str = concat!(
    "aicos-api/",
    env!("CARGO_PKG_VERSION"),
    "/channel-adapters-21b"
);
/// How long one provider call may take before its outcome is unknown.
const TIMEOUT: Duration = Duration::from_secs(10);
/// Longest provider backoff honored as given (seconds); longer answers are capped here.
pub(in crate::resources::channels) const BACKOFF_MAX: i64 = 3600;
/// Inbound freshness: at most five minutes old, one minute ahead.
pub(in crate::resources::channels) fn fresh(at: i64, now: i64) -> bool {
    (now - 300..=now + 60).contains(&at)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::resources::channels) enum Provider {
    Slack,
    Discord,
    Wecom,
    Lark,
    Dingtalk,
    Wechat,
}

impl Provider {
    pub const ALL: [Provider; 6] = [
        Provider::Slack,
        Provider::Discord,
        Provider::Wecom,
        Provider::Lark,
        Provider::Dingtalk,
        Provider::Wechat,
    ];

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|p| p.as_str() == s)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Provider::Slack => "slack",
            Provider::Discord => "discord",
            Provider::Wecom => "wecom",
            Provider::Lark => "lark",
            Provider::Dingtalk => "dingtalk",
            Provider::Wechat => "wechat",
        }
    }

    /// Credential roles in the order they are stored in the account's reference list.
    pub fn roles(self) -> &'static [Role] {
        match self {
            Provider::Slack => &[Role::BotToken, Role::SigningSecret],
            Provider::Discord => &[Role::BotToken, Role::PublicKey],
            Provider::Wecom => &[
                Role::CorpId,
                Role::AgentId,
                Role::CorpSecret,
                Role::CallbackToken,
                Role::EncodingAesKey,
            ],
            Provider::Lark => &[
                Role::AppId,
                Role::AppSecret,
                Role::VerificationToken,
                Role::EncryptKey,
            ],
            Provider::Dingtalk => &[Role::ClientId, Role::ClientSecret],
            // No permitted integration: nothing to configure.
            Provider::Wechat => &[],
        }
    }

    /// The environment variable naming this provider's loopback stand-in.
    fn stand_in_var(self) -> Option<&'static str> {
        match self {
            Provider::Slack => Some("SLACK_API_URL"),
            Provider::Discord => Some("DISCORD_API_URL"),
            Provider::Wecom => Some("WECOM_API_URL"),
            Provider::Lark => Some("LARK_API_URL"),
            Provider::Dingtalk => Some("DINGTALK_API_URL"),
            Provider::Wechat => None,
        }
    }
}

/// One credential an account needs, stored only as a `vault:`/`env:` reference.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::resources::channels) enum Role {
    BotToken,
    SigningSecret,
    PublicKey,
    CorpId,
    AgentId,
    CorpSecret,
    CallbackToken,
    EncodingAesKey,
    AppId,
    AppSecret,
    VerificationToken,
    EncryptKey,
    ClientId,
    ClientSecret,
}

impl Role {
    /// The request/response key (`credentials.<key>`).
    pub fn key(self) -> &'static str {
        match self {
            Role::BotToken => "botToken",
            Role::SigningSecret => "signingSecret",
            Role::PublicKey => "publicKey",
            Role::CorpId => "corpId",
            Role::AgentId => "agentId",
            Role::CorpSecret => "corpSecret",
            Role::CallbackToken => "callbackToken",
            Role::EncodingAesKey => "encodingAesKey",
            Role::AppId => "appId",
            Role::AppSecret => "appSecret",
            Role::VerificationToken => "verificationToken",
            Role::EncryptKey => "encryptKey",
            Role::ClientId => "clientId",
            Role::ClientSecret => "clientSecret",
        }
    }
}

/// Resolved credential values for one call (never logged, never returned).
#[derive(Default)]
pub(in crate::resources::channels) struct Creds(Vec<(Role, zeroize::Zeroizing<String>)>);

impl Creds {
    pub fn with(mut self, role: Role, value: &str) -> Self {
        self.0
            .push((role, zeroize::Zeroizing::new(value.to_owned())));
        self
    }
    pub fn get(&self, role: Role) -> Option<&str> {
        self.0
            .iter()
            .find(|(r, _)| *r == role)
            .map(|(_, v)| v.as_str())
    }
}

/// A credential value that may go into a header, path or query: printable ASCII, bounded.
pub(in crate::resources::channels) fn header_safe(v: &str) -> bool {
    (1..=512).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_graphic())
}

// ------------------------------------------------------------------ operations and qualification

/// An operation qualified on its own: a passing credential check says nothing about delivery.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::resources::channels) enum Operation {
    CredentialCheck,
    InboundEvent,
    TextDelivery,
    DocumentReturn,
    ImageReturn,
    Revocation,
}

impl Operation {
    pub const ALL: [Operation; 6] = [
        Operation::CredentialCheck,
        Operation::InboundEvent,
        Operation::TextDelivery,
        Operation::DocumentReturn,
        Operation::ImageReturn,
        Operation::Revocation,
    ];
    pub fn as_str(self) -> &'static str {
        match self {
            Operation::CredentialCheck => "credential_check",
            Operation::InboundEvent => "inbound_event",
            Operation::TextDelivery => "text_delivery",
            Operation::DocumentReturn => "document_return",
            Operation::ImageReturn => "image_return",
            Operation::Revocation => "revocation",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|o| o.as_str() == s)
    }
}

/// Where an operation stands at this build. `Qualified` comes only from current live evidence in
/// the reviewed manifest ([`qualification`], Cowork 21b), never from a stand-in observation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::resources::channels) enum QState {
    /// The adapter implements it; no live evidence has been recorded.
    NotRun,
    /// This build has no adapter path for it.
    Unsupported,
    /// It may not be attempted (no permitted integration).
    Blocked,
    /// Current live evidence for this account and build (Cowork 21b).
    Qualified,
}

impl QState {
    pub fn as_str(self) -> &'static str {
        match self {
            QState::NotRun => "not_run",
            QState::Unsupported => "unsupported",
            QState::Blocked => "blocked",
            QState::Qualified => "qualified",
        }
    }
}

/// The qualification record of one provider and operation at this build.
pub(in crate::resources::channels) fn qualification(
    p: Provider,
    op: Operation,
) -> (QState, &'static str) {
    use Operation::*;
    match (p, op) {
        (Provider::Wechat, _) => (QState::Blocked, "no_permitted_integration"),
        // Cowork 21b: the 20b return custody (requests, selections, attempts) is Telegram-specific,
        // so a reviewed source, exact bound recipient, authorized bytes and a durable provider
        // receipt cannot be represented for these providers yet.
        (Provider::Slack | Provider::Discord | Provider::Wecom, DocumentReturn | ImageReturn) => {
            (QState::Unsupported, "return_custody_unrepresentable")
        }
        (_, DocumentReturn | ImageReturn) => (QState::Unsupported, "file_upload_not_implemented"),
        // Revocation is observed on the provider (app uninstalled, token revoked) and needs a
        // live account to witness; the local disconnect path is the existing binding disconnect.
        _ => (QState::NotRun, "no_live_evidence"),
    }
}

/// Every qualification record of one provider, as the contract's `ChannelQualification`, with
/// its reviewed evidence judged against the account as it is now (Cowork 21b).
pub(in crate::resources::channels) fn qualification_records(
    p: Provider,
    facts: Option<&qualification::Facts<'_>>,
) -> Vec<Value> {
    qualification::records(p, facts)
}

// ------------------------------------------------------------------ outcomes

#[derive(Debug, PartialEq)]
pub(in crate::resources::channels) enum Identity {
    /// The provider answered with the account (workspace, server, corp, app) and, where it has
    /// one, the bot's own actor ID. All IDs are opaque provider-scoped text.
    Account {
        account: String,
        actor: Option<String>,
        display: Option<String>,
    },
    /// The provider refused the credentials (or they are not credentials).
    Rejected,
    /// No usable answer.
    Unavailable,
}

#[derive(Debug, PartialEq)]
pub(in crate::resources::channels) enum Sent {
    /// Provider-confirmed: its opaque message reference.
    Delivered(String),
    /// Accepted for asynchronous processing under this reference; delivery is not confirmed.
    Accepted(String),
    /// Not accepted; retry no sooner than this many seconds.
    RateLimited(i64),
    /// The provider refused it (HTTP status, sanitized reason).
    Rejected(u16, &'static str),
    /// No connection was made: nothing can have been delivered.
    Unreached,
    /// It may or may not have been delivered.
    Unknown(Option<u16>),
}

/// What to do after a send. An ambiguous outcome is reconciled, never blindly retried. Used by
/// the delivery integration (integrator-owned `bindings/delivery.rs`).
#[derive(Debug, PartialEq)]
pub(in crate::resources::channels) enum Next {
    Done,
    Backoff(i64),
    Retry,
    Reconcile,
    Stop,
}

pub(in crate::resources::channels) fn next_step(sent: &Sent) -> Next {
    match sent {
        Sent::Delivered(_) => Next::Done,
        Sent::Accepted(_) | Sent::Unknown(_) => Next::Reconcile,
        Sent::RateLimited(s) => Next::Backoff((*s).clamp(1, BACKOFF_MAX)),
        Sent::Unreached => Next::Retry,
        Sent::Rejected(..) => Next::Stop,
    }
}

/// A sanitized reason for a 4xx refusal.
pub(in crate::resources::channels) fn reason(status: u16) -> &'static str {
    match status {
        401 => "token_rejected",
        403 | 404 => "recipient_unavailable",
        _ => "provider_rejected",
    }
}

/// One authenticated inbound message, normalized. Every ID is opaque provider-scoped text.
#[derive(Debug, PartialEq)]
pub(in crate::resources::channels) struct Inbound {
    pub event_id: String,
    /// The provider account it arrived for (workspace, server, corp, tenant), when stated.
    pub account: Option<String>,
    pub actor: String,
    pub conversation: String,
    /// A one-to-one conversation with the app.
    pub direct: bool,
    pub from_bot: bool,
    pub text: Option<String>,
    /// Provider time in seconds, when stated.
    pub at: Option<i64>,
}

#[derive(Debug, PartialEq)]
pub(in crate::resources::channels) enum Verdict {
    /// Answer the provider's URL or endpoint check with this body; nothing else happens.
    Handshake(Value),
    Message(Inbound),
    /// Authenticated, recorded for deduplication, otherwise ignored.
    Other(String),
}

#[derive(Debug, PartialEq)]
pub(in crate::resources::channels) enum Refusal {
    /// Missing or wrong signature, token or timestamp.
    Unauthenticated,
    /// Authenticated but not a payload this adapter reads.
    Malformed,
    /// Authenticated, but this build cannot read it (e.g. encrypted payloads).
    Unsupported(&'static str),
}

/// Constant-time equality of two secrets (compared as SHA-256 digests).
pub(in crate::resources::channels) fn same_secret(a: &[u8], b: &[u8]) -> bool {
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

/// A header as bounded text.
pub(in crate::resources::channels) fn header<'a>(h: &'a HeaderMap, name: &str) -> Option<&'a str> {
    h.get(name)
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty() && s.len() <= 512)
}

/// Bounded, control-free text from a payload.
pub(in crate::resources::channels) fn clean(s: &str, max: usize) -> Option<String> {
    let out: String = s.chars().filter(|c| !c.is_control()).take(max).collect();
    (!out.trim().is_empty()).then_some(out)
}

/// An opaque provider ID: 1..=256 printable characters, no controls.
pub(in crate::resources::channels) fn opaque(v: &Value) -> Option<String> {
    let s = match v {
        Value::String(s) => s.clone(),
        Value::Number(n) if n.is_i64() || n.is_u64() => n.to_string(),
        _ => return None,
    };
    ((1..=256).contains(&s.len()) && !s.chars().any(char::is_control)).then_some(s)
}

/// A pairing code in a message: the code alone, or after `pair`/`start` (with or without `/`).
/// Codes are 32 characters of unpadded base64url (24 random bytes).
pub(in crate::resources::channels) fn pairing_code(text: &str) -> Option<&str> {
    let mut words = text.split_whitespace();
    let first = words.next()?;
    let code = match first.trim_start_matches('/') {
        "pair" | "start" => words.next()?,
        _ => first,
    };
    if words.next().is_some() {
        return None;
    }
    (code.len() == 32
        && code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
    .then_some(code)
}

// ------------------------------------------------------------------ stand-in executor

/// One outbound provider call, built by a provider module.
#[derive(Debug, PartialEq)]
pub(in crate::resources::channels) struct Call {
    pub post: bool,
    /// Path and query, starting with `/`.
    pub path: String,
    pub headers: Vec<(&'static str, String)>,
    pub body: Option<Value>,
}

/// A provider's answer to one call.
#[derive(Debug, PartialEq)]
pub(in crate::resources::channels) enum Answer {
    Unreached,
    /// The connection was made but the outcome is unknown (timeout, broken reply).
    Broken(Option<u16>),
    Got {
        status: u16,
        retry_after: Option<i64>,
        body: Value,
    },
}

pub(in crate::resources::channels) struct Adapter {
    pub provider: Provider,
    base: url::Url,
    client: reqwest::Client,
}

/// The adapter for this deployment, or none while it is not qualified for this destination:
/// only a loopback stand-in, only where loopback integration targets are allowed.
pub(in crate::resources::channels) fn adapter(app: &App, provider: Provider) -> Option<Adapter> {
    let raw = std::env::var(provider.stand_in_var()?).ok()?;
    let base = url::Url::parse(raw.trim()).ok()?;
    if !app.loopback_integrations || !stand_in(&base) {
        return None;
    }
    Some(Adapter {
        provider,
        base,
        client: app.provider_http.clone()?,
    })
}

/// A local stand-in: plain loopback host, no credentials, query or fragment.
pub(in crate::resources::channels) fn stand_in(u: &url::Url) -> bool {
    let loopback = match u.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(d)) => d == "localhost",
        None => false,
    };
    loopback
        && matches!(u.scheme(), "http" | "https")
        && u.username().is_empty()
        && u.password().is_none()
        && u.query().is_none()
        && u.fragment().is_none()
}

impl Adapter {
    pub async fn call(&self, call: &Call) -> Answer {
        let base = self.base.as_str().trim_end_matches('/');
        let Ok(url) = url::Url::parse(&format!("{base}{}", call.path)) else {
            return Answer::Unreached;
        };
        // The joined URL must stay on the stand-in.
        if url.host() != self.base.host() || url.port() != self.base.port() {
            return Answer::Unreached;
        }
        let mut req = if call.post {
            self.client.post(url)
        } else {
            self.client.get(url)
        }
        .timeout(TIMEOUT);
        for (k, v) in &call.headers {
            req = req.header(*k, v);
        }
        if let Some(body) = &call.body {
            req = req
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(body.to_string());
        }
        match req.send().await {
            Err(e) if e.is_connect() => Answer::Unreached,
            Err(_) => Answer::Broken(None),
            Ok(res) => {
                let status = res.status().as_u16();
                let retry_after = res
                    .headers()
                    .get(reqwest::header::RETRY_AFTER)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.trim().parse::<f64>().ok())
                    .map(|s| (s.ceil() as i64).clamp(1, BACKOFF_MAX));
                match res.bytes().await.ok().and_then(|b| {
                    if b.is_empty() {
                        Some(Value::Null)
                    } else {
                        serde_json::from_slice::<Value>(&b).ok()
                    }
                }) {
                    Some(body) => Answer::Got {
                        status,
                        retry_after,
                        body,
                    },
                    None if status == 429 => Answer::Got {
                        status,
                        retry_after,
                        body: Value::Null,
                    },
                    None => Answer::Broken(Some(status)),
                }
            }
        }
    }

    /// The provider's credential check: a token exchange where the provider needs one, then
    /// its identity read.
    pub async fn identity(&self, creds: &Creds) -> Identity {
        let token = match self.token(creds).await {
            Ok(t) => t,
            Err(i) => return i,
        };
        let Some(call) = identity_call(self.provider, creds, token.as_deref()) else {
            // DingTalk has no identity read: the token grant is the check. Elsewhere no call
            // means the credentials are not of the provider's shape, so they are never sent.
            return match (self.provider, token) {
                (Provider::Dingtalk, Some(_)) => dingtalk::identity_of_grant(creds),
                _ => Identity::Rejected,
            };
        };
        identity_of(self.provider, &self.call(&call).await, creds)
    }

    /// Plain text to one conversation.
    pub async fn send_text(&self, creds: &Creds, conversation: &str, text: &str) -> Sent {
        let token = match self.token(creds).await {
            Ok(t) => t,
            Err(Identity::Rejected) => return Sent::Rejected(401, "token_rejected"),
            Err(_) => return Sent::Unreached,
        };
        let Some(call) = text_call(self.provider, creds, token.as_deref(), conversation, text)
        else {
            return Sent::Rejected(400, "provider_rejected");
        };
        sent_of(self.provider, &self.call(&call).await)
    }

    /// A DingTalk action card linking one authenticated record (no other provider has one here:
    /// they get plain text).
    pub async fn send_card(
        &self,
        creds: &Creds,
        user: &str,
        title: &str,
        text: &str,
        link: &str,
    ) -> Sent {
        if self.provider != Provider::Dingtalk {
            return Sent::Rejected(400, "provider_rejected");
        }
        let token = match self.token(creds).await {
            Ok(t) => t,
            Err(Identity::Rejected) => return Sent::Rejected(401, "token_rejected"),
            Err(_) => return Sent::Unreached,
        };
        let Some(call) = token
            .as_deref()
            .and_then(|t| dingtalk::card_call(creds, t, user, title, text, link))
        else {
            return Sent::Rejected(400, "provider_rejected");
        };
        sent_of(self.provider, &self.call(&call).await)
    }

    async fn token(&self, creds: &Creds) -> Result<Option<String>, Identity> {
        let call = match self.provider {
            Provider::Wecom => wecom::token_call(creds),
            Provider::Lark => lark::token_call(creds),
            Provider::Dingtalk => dingtalk::token_call(creds),
            _ => return Ok(None),
        }
        .ok_or(Identity::Rejected)?;
        let answer = self.call(&call).await;
        match self.provider {
            Provider::Wecom => wecom::token_of(&answer),
            Provider::Lark => lark::token_of(&answer),
            _ => dingtalk::token_of(&answer),
        }
        .map(Some)
    }
}

fn identity_call(p: Provider, creds: &Creds, token: Option<&str>) -> Option<Call> {
    match p {
        Provider::Slack => slack::identity_call(creds),
        Provider::Discord => discord::identity_call(creds),
        Provider::Wecom => wecom::identity_call(creds, token?),
        Provider::Lark => lark::identity_call(token?),
        Provider::Dingtalk | Provider::Wechat => None,
    }
}

fn identity_of(p: Provider, a: &Answer, creds: &Creds) -> Identity {
    match p {
        Provider::Slack => slack::identity_of(a),
        Provider::Discord => discord::identity_of(a),
        Provider::Wecom => wecom::identity_of(a, creds),
        Provider::Lark => lark::identity_of(a, creds),
        Provider::Dingtalk | Provider::Wechat => Identity::Unavailable,
    }
}

fn text_call(
    p: Provider,
    creds: &Creds,
    token: Option<&str>,
    conversation: &str,
    text: &str,
) -> Option<Call> {
    match p {
        Provider::Slack => slack::text_call(creds, conversation, text),
        Provider::Discord => discord::text_call(creds, conversation, text),
        Provider::Wecom => wecom::text_call(creds, token?, conversation, text),
        Provider::Lark => lark::text_call(token?, conversation, text),
        Provider::Dingtalk => dingtalk::text_call(creds, token?, conversation, text),
        Provider::Wechat => None,
    }
}

fn sent_of(p: Provider, a: &Answer) -> Sent {
    match a {
        Answer::Unreached => return Sent::Unreached,
        Answer::Broken(s) => return Sent::Unknown(*s),
        Answer::Got { .. } => {}
    }
    match p {
        Provider::Slack => slack::sent_of(a),
        Provider::Discord => discord::sent_of(a),
        Provider::Wecom => wecom::sent_of(a),
        Provider::Lark => lark::sent_of(a),
        Provider::Dingtalk => dingtalk::sent_of(a),
        Provider::Wechat => Sent::Rejected(400, "provider_rejected"),
    }
}

/// Authenticate and read one inbound request for a provider.
pub(in crate::resources::channels) fn authenticate(
    p: Provider,
    headers: &HeaderMap,
    query: Option<&str>,
    raw: &[u8],
    creds: &Creds,
    now: i64,
) -> Result<Verdict, Refusal> {
    match p {
        Provider::Slack => slack::authenticate(headers, raw, creds, now),
        Provider::Discord => discord::authenticate(headers, raw, creds, now),
        Provider::Wecom => wecom::authenticate(query, raw, creds, now),
        Provider::Lark => lark::authenticate(raw, creds, now),
        Provider::Dingtalk => dingtalk::authenticate(headers, raw, creds, now),
        Provider::Wechat => wechat::authenticate(),
    }
}

/// The HTTP body that acknowledges an accepted inbound message (Discord needs an interaction
/// response; the others take any 2xx).
pub(in crate::resources::channels) fn acknowledgement(p: Provider, notice: &str) -> Value {
    match p {
        Provider::Discord => discord::ephemeral(notice),
        _ => json!({"ok": true}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn providers_round_trip_and_exclude_telegram() {
        for p in Provider::ALL {
            assert_eq!(Provider::parse(p.as_str()), Some(p));
        }
        assert_eq!(Provider::parse("telegram"), None);
        assert_eq!(Provider::parse("Slack"), None);
    }

    #[test]
    fn one_record_per_provider_and_operation_none_enabled() {
        for p in Provider::ALL {
            let records = qualification_records(p, None);
            assert_eq!(records.len(), 6);
            for r in &records {
                assert_eq!(r["liveEnabled"], false);
                assert_ne!(r["state"], "qualified");
            }
        }
        assert_eq!(
            qualification(Provider::Wechat, Operation::TextDelivery).0,
            QState::Blocked
        );
        assert_eq!(
            qualification(Provider::Slack, Operation::ImageReturn).0,
            QState::Unsupported
        );
        // Cowork 21b: WeCom callbacks are decrypted; file returns wait for provider custody.
        assert_eq!(
            qualification(Provider::Wecom, Operation::InboundEvent).0,
            QState::NotRun
        );
        assert_eq!(
            qualification(Provider::Wecom, Operation::DocumentReturn),
            (QState::Unsupported, "return_custody_unrepresentable")
        );
        assert_eq!(
            qualification(Provider::Discord, Operation::CredentialCheck).0,
            QState::NotRun
        );
    }

    #[test]
    fn roles_are_distinct_per_provider() {
        for p in Provider::ALL {
            let keys: Vec<_> = p.roles().iter().map(|r| r.key()).collect();
            let mut sorted = keys.clone();
            sorted.sort_unstable();
            sorted.dedup();
            assert_eq!(sorted.len(), keys.len());
            assert!(keys.len() <= 8);
        }
        assert!(Provider::Wechat.roles().is_empty());
    }

    #[test]
    fn only_loopback_stand_ins_are_reachable() {
        let ok = |s: &str| stand_in(&url::Url::parse(s).unwrap());
        assert!(ok("http://127.0.0.1:4545"));
        assert!(ok("http://localhost:9/"));
        assert!(!ok("https://slack.com"));
        assert!(!ok("https://discord.com/api"));
        assert!(!ok("http://10.0.0.1"));
        assert!(!ok("http://u:p@127.0.0.1"));
        assert!(!ok("http://127.0.0.1/?x=1"));
    }

    #[test]
    fn ambiguous_outcomes_are_reconciled_not_retried() {
        assert_eq!(next_step(&Sent::Delivered("1".into())), Next::Done);
        assert_eq!(next_step(&Sent::Accepted("k".into())), Next::Reconcile);
        assert_eq!(next_step(&Sent::Unknown(Some(502))), Next::Reconcile);
        assert_eq!(next_step(&Sent::Unknown(None)), Next::Reconcile);
        assert_eq!(next_step(&Sent::RateLimited(0)), Next::Backoff(1));
        assert_eq!(
            next_step(&Sent::RateLimited(99_999)),
            Next::Backoff(BACKOFF_MAX)
        );
        assert_eq!(next_step(&Sent::Unreached), Next::Retry);
        assert_eq!(next_step(&Sent::Rejected(403, "x")), Next::Stop);
    }

    #[test]
    fn pairing_codes_are_read_strictly() {
        let code = "abcdefghijklmnopqrstuvwxyzAB-_01";
        assert_eq!(code.len(), 32);
        assert_eq!(pairing_code(code), Some(code));
        assert_eq!(pairing_code(&format!("/pair {code}")), Some(code));
        assert_eq!(pairing_code(&format!("start  {code} ")), Some(code));
        assert_eq!(pairing_code(&format!("pair {code} extra")), None);
        assert_eq!(pairing_code("pair short"), None);
        assert_eq!(pairing_code("hello there"), None);
        assert_eq!(pairing_code(""), None);
    }

    #[test]
    fn opaque_ids_accept_text_and_integers_only() {
        assert_eq!(opaque(&json!("U123")), Some("U123".into()));
        assert_eq!(opaque(&json!(42)), Some("42".into()));
        assert_eq!(opaque(&json!(1.5)), None);
        assert_eq!(opaque(&json!("")), None);
        assert_eq!(opaque(&json!("a\nb")), None);
        assert_eq!(opaque(&json!("x".repeat(257))), None);
    }

    #[test]
    fn credential_values_must_be_header_safe() {
        assert!(header_safe("xoxb-123-abc"));
        assert!(!header_safe(""));
        assert!(!header_safe("a b"));
        assert!(!header_safe("a\r\nX-Evil: 1"));
    }
}
