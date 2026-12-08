//! ADR-0232: the Telegram Bot API adapter. **Not yet qualified.** Until an organization-controlled
//! bot and conversation pass qualification, this adapter talks only to a loopback stand-in named
//! by `TELEGRAM_BOT_API_URL`, and only where loopback integration targets are allowed (development
//! and test). Any other base URL, including the real Telegram endpoint, leaves the adapter
//! unavailable: bots stay unverified and queued sends stay queued. No request ever carries the
//! bot token anywhere but in the request path to that base URL, and no error text is recorded.
use crate::App;
use serde_json::{Value, json};
use std::time::Duration;

/// How long one provider call may take before its outcome is unknown.
const TIMEOUT: Duration = Duration::from_secs(10);
/// Longest provider backoff honored as given (seconds); longer answers are capped here.
const BACKOFF_MAX: i64 = 3600;

pub(in crate::resources::channels) struct Adapter {
    base: url::Url,
    client: reqwest::Client,
}

/// The adapter for this deployment, or none while it is not qualified for this destination.
pub(in crate::resources::channels) fn adapter(app: &App) -> Option<Adapter> {
    let raw = std::env::var("TELEGRAM_BOT_API_URL").ok()?;
    let base = url::Url::parse(raw.trim()).ok()?;
    if !app.loopback_integrations || !stand_in(&base) {
        return None;
    }
    Some(Adapter {
        base,
        client: app.provider_http.clone()?,
    })
}

/// A local stand-in: plain loopback host, no credentials, query or fragment.
fn stand_in(u: &url::Url) -> bool {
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

/// Bot API tokens are `<bot id>:<secret>`; anything else is never sent.
fn token_shape(token: &str) -> bool {
    let Some((id, secret)) = token.split_once(':') else {
        return false;
    };
    (1..=20).contains(&id.len())
        && id.bytes().all(|b| b.is_ascii_digit())
        && (20..=100).contains(&secret.len())
        && secret
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[cfg_attr(test, derive(Debug, PartialEq))]
pub(in crate::resources::channels) enum Identity {
    Bot {
        id: i64,
        username: String,
    },
    /// The provider refused the token (or it is not a token).
    Rejected,
    /// No usable answer.
    Unavailable,
}

#[cfg_attr(test, derive(Debug, PartialEq))]
pub(in crate::resources::channels) enum Sent {
    /// Provider-confirmed: its message id.
    Delivered(i64),
    /// 429: not accepted; retry no sooner than this many seconds.
    RateLimited(i64),
    /// The provider refused it (HTTP status, sanitized reason).
    Rejected(u16, &'static str),
    /// No connection was made: nothing can have been delivered.
    Unreached,
    /// It may or may not have been delivered (timeout, broken reply, server error).
    Unknown(Option<u16>),
}

impl Adapter {
    fn method(&self, token: &str, name: &str) -> Option<url::Url> {
        let base = self.base.as_str().trim_end_matches('/');
        url::Url::parse(&format!("{base}/bot{token}/{name}")).ok()
    }

    /// `getMe`: the bot's own identity.
    pub(in crate::resources::channels) async fn identity(&self, token: &str) -> Identity {
        if !token_shape(token) {
            return Identity::Rejected;
        }
        let Some(url) = self.method(token, "getMe") else {
            return Identity::Rejected;
        };
        let Ok(res) = self.client.get(url).timeout(TIMEOUT).send().await else {
            return Identity::Unavailable;
        };
        let status = res.status().as_u16();
        let body: Value = res
            .bytes()
            .await
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or(Value::Null);
        identity_of(status, &body)
    }

    /// `sendMessage` of plain text to one chat.
    pub(in crate::resources::channels) async fn send(
        &self,
        token: &str,
        chat: i64,
        text: &str,
    ) -> Sent {
        if !token_shape(token) {
            return Sent::Rejected(401, "token_rejected");
        }
        let Some(url) = self.method(token, "sendMessage") else {
            return Sent::Rejected(401, "token_rejected");
        };
        let request = self
            .client
            .post(url)
            .timeout(TIMEOUT)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(
                json!({"chat_id": chat, "text": text, "link_preview_options": {"is_disabled": true}})
                    .to_string(),
            );
        classify(request.send().await).await
    }
}

/// A file to return (ADR-0232 addendum, Cowork 20b): a document or an image (photo).
pub(in crate::resources::channels) struct FileSend<'a> {
    pub image: bool,
    pub name: &'a str,
    pub mime: &'a str,
    pub bytes: &'a [u8],
    pub caption: &'a str,
}

impl Adapter {
    /// `sendDocument` or `sendPhoto` of one file to one chat, as multipart/form-data. The bytes go
    /// only to this adapter's base URL; the outcome is classified exactly as for text.
    pub(in crate::resources::channels) async fn send_file(
        &self,
        token: &str,
        chat: i64,
        file: &FileSend<'_>,
    ) -> Sent {
        if !token_shape(token) {
            return Sent::Rejected(401, "token_rejected");
        }
        let (method, field) = if file.image {
            ("sendPhoto", "photo")
        } else {
            ("sendDocument", "document")
        };
        let Some(url) = self.method(token, method) else {
            return Sent::Rejected(401, "token_rejected");
        };
        let (boundary, body) = multipart(chat, field, file);
        let request = self
            .client
            .post(url)
            .timeout(TIMEOUT)
            .header(
                reqwest::header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(body);
        classify(request.send().await).await
    }
}

/// Classify a provider answer to a send (shared by text and file sends).
async fn classify(result: Result<reqwest::Response, reqwest::Error>) -> Sent {
    match result {
        Err(e) if e.is_connect() => Sent::Unreached,
        Err(_) => Sent::Unknown(None),
        Ok(res) => {
            let status = res.status().as_u16();
            let body = res
                .bytes()
                .await
                .map_err(|_| ())
                .and_then(|b| serde_json::from_slice::<Value>(&b).map_err(|_| ()));
            match body {
                Ok(body) => sent_of(status, &body),
                Err(_) if status == 429 => Sent::RateLimited(30),
                Err(_) if (400..500).contains(&status) => Sent::Rejected(status, reason(status)),
                Err(_) => Sent::Unknown(Some(status)),
            }
        }
    }
}

/// A multipart/form-data body: `chat_id`, an optional `caption` and the file part. Names and
/// MIME types are validated by the caller (plain ASCII, no quotes or line breaks).
fn multipart(chat: i64, field: &str, file: &FileSend<'_>) -> (String, Vec<u8>) {
    let boundary = format!(
        "aicos-{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, file.bytes).as_ref())
    );
    let safe = |s: &str| {
        s.chars()
            .filter(|c| c.is_ascii_graphic() && *c != '"' && *c != '\\')
            .collect::<String>()
    };
    let mut out = Vec::with_capacity(file.bytes.len() + 512);
    let mut part = |headers: String, data: &[u8]| {
        out.extend_from_slice(format!("--{boundary}\r\n{headers}\r\n\r\n").as_bytes());
        out.extend_from_slice(data);
        out.extend_from_slice(b"\r\n");
    };
    part(
        "Content-Disposition: form-data; name=\"chat_id\"".into(),
        chat.to_string().as_bytes(),
    );
    if !file.caption.is_empty() {
        part(
            "Content-Disposition: form-data; name=\"caption\"\r\nContent-Type: text/plain; charset=utf-8".into(),
            file.caption.as_bytes(),
        );
    }
    let mime = file.mime.replace(['\r', '\n'], "");
    part(
        format!(
            "Content-Disposition: form-data; name=\"{field}\"; filename=\"{}\"\r\nContent-Type: {mime}",
            safe(file.name)
        ),
        file.bytes,
    );
    out.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    (boundary, out)
}

fn identity_of(status: u16, body: &Value) -> Identity {
    if status == 401 || status == 404 {
        return Identity::Rejected;
    }
    let result = &body["result"];
    match (
        status,
        body["ok"].as_bool(),
        result["id"].as_i64(),
        result["is_bot"].as_bool(),
        result["username"].as_str(),
    ) {
        (200, Some(true), Some(id), Some(true), Some(name))
            if id > 0
                && (5..=64).contains(&name.len())
                && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') =>
        {
            Identity::Bot {
                id,
                username: name.to_owned(),
            }
        }
        _ => Identity::Unavailable,
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        401 => "token_rejected",
        403 => "recipient_blocked",
        _ => "provider_rejected",
    }
}

fn sent_of(status: u16, body: &Value) -> Sent {
    match status {
        200 => match (body["ok"].as_bool(), body["result"]["message_id"].as_i64()) {
            (Some(true), Some(id)) if id > 0 => Sent::Delivered(id),
            _ => Sent::Unknown(Some(200)),
        },
        429 => Sent::RateLimited(
            body["parameters"]["retry_after"]
                .as_i64()
                .unwrap_or(30)
                .clamp(1, BACKOFF_MAX),
        ),
        400..=499 => Sent::Rejected(status, reason(status)),
        _ => Sent::Unknown(Some(status)),
    }
}

/// One inbound update as the ingress reads it.
#[cfg_attr(test, derive(Debug, PartialEq))]
pub(super) struct Message {
    pub update_id: i64,
    pub message_id: i64,
    pub date: i64,
    pub chat_id: i64,
    pub private: bool,
    pub from_id: i64,
    pub from_bot: bool,
    pub display: Option<String>,
    pub text: Option<String>,
}

#[cfg_attr(test, derive(Debug, PartialEq))]
pub(super) enum Update {
    Message(Message),
    /// Any other update kind: recorded for deduplication, otherwise ignored.
    Other(i64),
}

/// A Telegram `Update`, or none when the body is not one.
pub(super) fn update(v: &serde_json::Map<String, Value>) -> Option<Update> {
    let update_id = v.get("update_id")?.as_i64().filter(|n| *n >= 0)?;
    let Some(m) = v.get("message").and_then(Value::as_object) else {
        return Some(Update::Other(update_id));
    };
    let chat = m.get("chat")?.as_object()?;
    let from = m.get("from")?.as_object()?;
    let from_id = from.get("id")?.as_i64().filter(|n| *n > 0)?;
    let display = from
        .get("username")
        .and_then(Value::as_str)
        .map(|u| format!("@{u}"))
        .or_else(|| {
            from.get("first_name")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .map(|s| {
            s.chars()
                .filter(|c| !c.is_control())
                .take(160)
                .collect::<String>()
        })
        .filter(|s| !s.trim().is_empty());
    Some(Update::Message(Message {
        update_id,
        message_id: m.get("message_id")?.as_i64()?,
        date: m.get("date")?.as_i64()?,
        chat_id: chat.get("id")?.as_i64()?,
        private: chat.get("type").and_then(Value::as_str) == Some("private"),
        from_id,
        from_bot: from.get("is_bot").and_then(Value::as_bool).unwrap_or(false),
        display,
        text: m.get("text").and_then(Value::as_str).map(str::to_owned),
    }))
}

#[cfg_attr(test, derive(Debug, PartialEq))]
pub(super) enum Command<'a> {
    Start(Option<&'a str>),
    Status,
    Draft(&'a str),
    /// Ask for a file (Cowork 20b), with an optional note for the reviewer.
    File(&'a str),
    Help,
}

/// The command a text names. `/cmd@ThisBot` is the same as `/cmd`; plain text is help.
pub(super) fn command(text: &str) -> Command<'_> {
    let text = text.trim();
    let (head, rest) = text
        .split_once(char::is_whitespace)
        .map_or((text, ""), |(h, r)| (h, r.trim()));
    let name = head.split('@').next().unwrap_or(head);
    match name {
        "/start" => Command::Start(Some(rest).filter(|r| !r.is_empty())),
        "/status" => Command::Status,
        "/draft" => Command::Draft(rest),
        "/file" => Command::File(rest),
        _ => Command::Help,
    }
}

/// Whether a message's provider date is current: at most 5 minutes old, 1 minute ahead.
pub(super) fn fresh(date: i64, now: i64) -> bool {
    (now - 300..=now + 60).contains(&date)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_loopback_stand_ins_are_reachable() {
        let ok = |s: &str| stand_in(&url::Url::parse(s).unwrap());
        assert!(ok("http://127.0.0.1:4545"));
        assert!(ok("http://localhost:9/"));
        assert!(ok("http://[::1]:80"));
        assert!(!ok("https://api.telegram.org"));
        assert!(!ok("http://10.0.0.1"));
        assert!(!ok("http://user@127.0.0.1"));
        assert!(!ok("http://127.0.0.1/?x=1"));
    }

    #[test]
    fn tokens_must_look_like_bot_tokens() {
        assert!(token_shape("123456:AAbbCCddEEffGGhhIIjjKKllMM_-"));
        assert!(!token_shape("123456"));
        assert!(!token_shape("abc:AAbbCCddEEffGGhhIIjjKKll"));
        assert!(!token_shape("1:short"));
        assert!(!token_shape("1:AAbbCCddEEffGGhhIIjj/../x"));
    }

    #[test]
    fn identity_requires_a_bot_answer() {
        let ok = json!({"ok":true,"result":{"id":42,"is_bot":true,"username":"aicos_test_bot"}});
        assert_eq!(
            identity_of(200, &ok),
            Identity::Bot {
                id: 42,
                username: "aicos_test_bot".into()
            }
        );
        assert_eq!(identity_of(401, &json!({})), Identity::Rejected);
        let user = json!({"ok":true,"result":{"id":42,"is_bot":false,"username":"someone"}});
        assert_eq!(identity_of(200, &user), Identity::Unavailable);
        assert_eq!(identity_of(502, &json!({})), Identity::Unavailable);
    }

    #[test]
    fn only_a_confirmed_message_id_is_delivered() {
        assert_eq!(
            sent_of(200, &json!({"ok":true,"result":{"message_id":7}})),
            Sent::Delivered(7)
        );
        assert_eq!(sent_of(200, &json!({"ok":true})), Sent::Unknown(Some(200)));
        assert_eq!(
            sent_of(429, &json!({"ok":false,"parameters":{"retry_after":12}})),
            Sent::RateLimited(12)
        );
        assert_eq!(
            sent_of(429, &json!({"parameters":{"retry_after":999999}})),
            Sent::RateLimited(BACKOFF_MAX)
        );
        assert_eq!(
            sent_of(403, &json!({"ok":false})),
            Sent::Rejected(403, "recipient_blocked")
        );
        assert_eq!(
            sent_of(400, &json!({})),
            Sent::Rejected(400, "provider_rejected")
        );
        assert_eq!(sent_of(500, &json!({})), Sent::Unknown(Some(500)));
    }

    #[test]
    fn multipart_bodies_carry_the_chat_and_one_file() {
        let file = FileSend {
            image: false,
            name: "report\".txt",
            mime: "text/plain; charset=utf-8",
            bytes: b"hello",
            caption: "Q3",
        };
        let (boundary, body) = multipart(42, "document", &file);
        let text = String::from_utf8(body).unwrap();
        assert!(text.starts_with(&format!("--{boundary}\r\n")));
        assert!(text.contains("name=\"chat_id\"\r\n\r\n42\r\n"));
        assert!(text.contains("name=\"caption\""));
        assert!(text.contains("name=\"document\"; filename=\"report.txt\""));
        assert!(text.contains("\r\n\r\nhello\r\n"));
        assert!(text.ends_with(&format!("--{boundary}--\r\n")));
    }

    #[test]
    fn updates_are_read_strictly() {
        let v = json!({"update_id":5,"message":{"message_id":9,"date":100,
            "chat":{"id":77,"type":"private"},"from":{"id":77,"is_bot":false,"username":"ann"},
            "text":"/status"}});
        assert_eq!(
            update(v.as_object().unwrap()),
            Some(Update::Message(Message {
                update_id: 5,
                message_id: 9,
                date: 100,
                chat_id: 77,
                private: true,
                from_id: 77,
                from_bot: false,
                display: Some("@ann".into()),
                text: Some("/status".into()),
            }))
        );
        let other = json!({"update_id":6,"edited_message":{}});
        assert_eq!(update(other.as_object().unwrap()), Some(Update::Other(6)));
        assert_eq!(update(json!({"message":{}}).as_object().unwrap()), None);
        let broken = json!({"update_id":7,"message":{"message_id":1}});
        assert_eq!(update(broken.as_object().unwrap()), None);
    }

    #[test]
    fn commands_parse_with_and_without_the_bot_suffix() {
        assert_eq!(command("/start abc"), Command::Start(Some("abc")));
        assert_eq!(command("/start"), Command::Start(None));
        assert_eq!(command("/status@aicos_bot"), Command::Status);
        assert_eq!(
            command("/draft  Ship the pricing page "),
            Command::Draft("Ship the pricing page")
        );
        assert_eq!(command("/draft"), Command::Draft(""));
        assert_eq!(
            command("/file the Q3 report"),
            Command::File("the Q3 report")
        );
        assert_eq!(command("/file@aicos_bot"), Command::File(""));
        assert_eq!(command("hello"), Command::Help);
    }

    #[test]
    fn freshness_window() {
        assert!(fresh(1000, 1000));
        assert!(fresh(700, 1000));
        assert!(!fresh(699, 1000));
        assert!(fresh(1060, 1000));
        assert!(!fresh(1061, 1000));
    }
}
