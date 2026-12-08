//! Discord (Cowork 21). **Not qualified.** The bot's identity comes from `GET /users/@me`; text
//! goes to `POST /channels/{id}/messages` with mentions disabled; inbound uses the Interactions
//! endpoint, authenticated with the application's Ed25519 public key over `timestamp || body`.
//! A PING is answered with a PONG. Cowork 21b: an interaction's `application_id` is its account
//! (compared with the verified bot/application ID, DMs included), and only a bot DM counts as
//! direct; a guild channel or a group DM never does.
use super::{
    Answer, Call, Creds, Identity, Inbound, Refusal, Role, Sent, Verdict, clean, fresh, header,
    header_safe, opaque, reason,
};
use axum::http::HeaderMap;
use serde_json::{Value, json};

const API: &str = "/api/v10";

fn token(creds: &Creds) -> Option<&str> {
    creds
        .get(Role::BotToken)
        .filter(|t| header_safe(t) && t.split('.').count() == 3)
}

/// A Discord snowflake: decimal digits.
fn snowflake(s: &str) -> bool {
    (1..=20).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
}

pub(in crate::resources::channels) fn identity_call(creds: &Creds) -> Option<Call> {
    Some(Call {
        post: false,
        path: format!("{API}/users/@me"),
        headers: vec![("authorization", format!("Bot {}", token(creds)?))],
        body: None,
    })
}

pub(in crate::resources::channels) fn identity_of(a: &Answer) -> Identity {
    match a {
        Answer::Got { status: 401, .. } => Identity::Rejected,
        Answer::Got {
            status: 200, body, ..
        } if body["bot"].as_bool() == Some(true) => match opaque(&body["id"]) {
            Some(id) => Identity::Account {
                // A bot user's ID is its application's ID.
                account: id.clone(),
                actor: Some(id),
                display: body["username"].as_str().and_then(|s| clean(s, 160)),
            },
            None => Identity::Unavailable,
        },
        _ => Identity::Unavailable,
    }
}

pub(in crate::resources::channels) fn text_call(
    creds: &Creds,
    conversation: &str,
    text: &str,
) -> Option<Call> {
    if !snowflake(conversation) {
        return None;
    }
    Some(Call {
        post: true,
        path: format!("{API}/channels/{conversation}/messages"),
        headers: vec![("authorization", format!("Bot {}", token(creds)?))],
        body: Some(json!({
            "content": text.chars().take(2000).collect::<String>(),
            "allowed_mentions": {"parse": []},
        })),
    })
}

pub(in crate::resources::channels) fn sent_of(a: &Answer) -> Sent {
    let Answer::Got {
        status,
        retry_after,
        body,
    } = a
    else {
        return Sent::Unknown(None);
    };
    match *status {
        200 | 201 => match opaque(&body["id"]) {
            Some(id) => Sent::Delivered(id),
            None => Sent::Unknown(Some(*status)),
        },
        429 => Sent::RateLimited(
            body["retry_after"]
                .as_f64()
                .map(|s| s.ceil() as i64)
                .or(*retry_after)
                .unwrap_or(30)
                .clamp(1, super::BACKOFF_MAX),
        ),
        s @ 400..=499 => Sent::Rejected(s, reason(s)),
        s => Sent::Unknown(Some(s)),
    }
}

pub(in crate::resources::channels) fn authenticate(
    h: &HeaderMap,
    raw: &[u8],
    creds: &Creds,
    now: i64,
) -> Result<Verdict, Refusal> {
    let key = creds
        .get(Role::PublicKey)
        .and_then(|k| hex::decode(k).ok())
        .filter(|k| k.len() == 32)
        .ok_or(Refusal::Unauthenticated)?;
    let sig = header(h, "x-signature-ed25519")
        .and_then(|s| hex::decode(s).ok())
        .filter(|s| s.len() == 64)
        .ok_or(Refusal::Unauthenticated)?;
    let ts = header(h, "x-signature-timestamp").ok_or(Refusal::Unauthenticated)?;
    let at: i64 = ts.parse().map_err(|_| Refusal::Unauthenticated)?;
    if !fresh(at, now) {
        return Err(Refusal::Unauthenticated);
    }
    let mut msg = Vec::with_capacity(ts.len() + raw.len());
    msg.extend_from_slice(ts.as_bytes());
    msg.extend_from_slice(raw);
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &key)
        .verify(&msg, &sig)
        .map_err(|_| Refusal::Unauthenticated)?;
    let body: Value = serde_json::from_slice(raw).map_err(|_| Refusal::Malformed)?;
    read(&body, at).ok_or(Refusal::Malformed)
}

fn read(body: &Value, at: i64) -> Option<Verdict> {
    match body["type"].as_i64()? {
        // PING
        1 => Some(Verdict::Handshake(json!({"type": 1}))),
        // APPLICATION_COMMAND: `/pair code:<code>`, `/status`, `/draft text:<…>`, …
        2 => {
            let id = opaque(&body["id"])?;
            let user = body.get("user").or_else(|| body.pointer("/member/user"))?;
            let name = body.pointer("/data/name")?.as_str()?;
            let args: Vec<&str> = body
                .pointer("/data/options")
                .and_then(Value::as_array)
                .map(|o| o.iter().filter_map(|x| x["value"].as_str()).collect())
                .unwrap_or_default();
            let text = std::iter::once(format!("/{name}"))
                .chain(args.into_iter().map(str::to_owned))
                .collect::<Vec<_>>()
                .join(" ");
            let conversation = opaque(&body["channel_id"])
                .or_else(|| body.pointer("/channel/id").and_then(opaque))?;
            Some(Verdict::Message(Inbound {
                event_id: id,
                // The interaction's application, compared with the account (the bot user's ID
                // is its application's ID). A server (guild) is a conversation's scope, not the
                // account, and a DM has none.
                // Missing: never matches, so it is refused as another account.
                account: Some(opaque(&body["application_id"]).unwrap_or_default()),
                actor: opaque(&user["id"])?,
                conversation,
                direct: direct(body),
                from_bot: user["bot"].as_bool().unwrap_or(false),
                text: clean(&text, 4000),
                at: Some(at),
            }))
        }
        _ => opaque(&body["id"]).map(Verdict::Other),
    }
}

/// A one-to-one DM between the person and the bot (Cowork 21b). No guild alone is not enough: a
/// group DM (private channel) has no guild either. The interaction's `context` must be the bot DM
/// (1) or, where Discord omits it, its channel must be a DM (type 1). Otherwise it is not direct.
fn direct(body: &Value) -> bool {
    if !body.get("guild_id").is_none_or(Value::is_null) {
        return false;
    }
    match body["context"].as_i64() {
        Some(c) => c == 1,
        None => body.pointer("/channel/type").and_then(Value::as_i64) == Some(1),
    }
}

/// An interaction response only the invoking person sees.
pub(in crate::resources::channels) fn ephemeral(text: &str) -> Value {
    json!({"type": 4, "data": {"content": text, "flags": 64, "allowed_mentions": {"parse": []}}})
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    fn pair() -> Ed25519KeyPair {
        Ed25519KeyPair::from_seed_unchecked(&[7u8; 32]).unwrap()
    }

    fn creds() -> Creds {
        Creds::default()
            .with(Role::BotToken, "MTA.Gx.abc")
            .with(Role::PublicKey, &hex::encode(pair().public_key().as_ref()))
    }

    fn signed(raw: &[u8], ts: i64) -> HeaderMap {
        let mut msg = ts.to_string().into_bytes();
        msg.extend_from_slice(raw);
        let mut h = HeaderMap::new();
        h.insert(
            "x-signature-ed25519",
            HeaderValue::from_str(&hex::encode(pair().sign(&msg).as_ref())).unwrap(),
        );
        h.insert(
            "x-signature-timestamp",
            HeaderValue::from_str(&ts.to_string()).unwrap(),
        );
        h
    }

    #[test]
    fn pings_are_answered_only_when_signed() {
        let raw = br#"{"type":1,"id":"1"}"#;
        assert_eq!(
            authenticate(&signed(raw, 500), raw, &creds(), 500),
            Ok(Verdict::Handshake(json!({"type":1})))
        );
        assert_eq!(
            authenticate(&signed(raw, 500), br#"{"type":1,"id":"2"}"#, &creds(), 500),
            Err(Refusal::Unauthenticated)
        );
        assert_eq!(
            authenticate(&signed(raw, 500), raw, &creds(), 900),
            Err(Refusal::Unauthenticated)
        );
        let other = Creds::default().with(Role::PublicKey, &"ab".repeat(32));
        assert_eq!(
            authenticate(&signed(raw, 500), raw, &other, 500),
            Err(Refusal::Unauthenticated)
        );
    }

    #[test]
    fn commands_carry_server_identity() {
        let raw = br#"{"type":2,"id":"99","application_id":"42","guild_id":"G1","channel_id":"C1",
            "member":{"user":{"id":"U1"}},"data":{"name":"pair","options":[{"name":"code","value":"abc"}]}}"#;
        assert_eq!(
            authenticate(&signed(raw, 500), raw, &creds(), 500),
            Ok(Verdict::Message(Inbound {
                event_id: "99".into(),
                account: Some("42".into()),
                actor: "U1".into(),
                conversation: "C1".into(),
                direct: false,
                from_bot: false,
                text: Some("/pair abc".into()),
                at: Some(500),
            }))
        );
        let dm = br#"{"type":2,"id":"100","application_id":"42","context":1,"channel_id":"D1","user":{"id":"U1"},"data":{"name":"status"}}"#;
        let Ok(Verdict::Message(m)) = authenticate(&signed(dm, 500), dm, &creds(), 500) else {
            panic!("expected a message");
        };
        assert!(m.direct);
        assert_eq!(m.text.as_deref(), Some("/status"));
    }

    #[test]
    fn guild_group_dm_and_bot_dm_are_told_apart() {
        let read = |raw: &[u8]| match authenticate(&signed(raw, 500), raw, &creds(), 500) {
            Ok(Verdict::Message(m)) => m,
            other => panic!("expected a message, got {other:?}"),
        };
        // A group DM (private channel) has no guild but is not a DM with the bot.
        let group = br#"{"type":2,"id":"1","application_id":"42","context":2,"channel_id":"G","user":{"id":"U1"},"data":{"name":"status"}}"#;
        assert!(!read(group).direct);
        // Without `context`, only a DM channel (type 1) counts.
        let typed = br#"{"type":2,"id":"2","application_id":"42","channel":{"id":"D","type":1},"user":{"id":"U1"},"data":{"name":"status"}}"#;
        assert!(read(typed).direct);
        let unknown = br#"{"type":2,"id":"3","application_id":"42","channel_id":"D","user":{"id":"U1"},"data":{"name":"status"}}"#;
        assert!(!read(unknown).direct);
        // A guild never counts, whatever else it says.
        let guild = br#"{"type":2,"id":"4","application_id":"42","guild_id":"G1","context":1,"channel_id":"C","member":{"user":{"id":"U1"}},"data":{"name":"status"}}"#;
        assert!(!read(guild).direct);
        // No application: never this account.
        let none = br#"{"type":2,"id":"5","context":1,"channel_id":"D","user":{"id":"U1"},"data":{"name":"status"}}"#;
        assert_eq!(read(none).account.as_deref(), Some(""));
    }

    #[test]
    fn identity_and_sends_are_classified() {
        let me = Answer::Got {
            status: 200,
            retry_after: None,
            body: json!({"id":"42","username":"aicos","bot":true}),
        };
        assert!(matches!(identity_of(&me), Identity::Account { account, .. } if account == "42"));
        let user = Answer::Got {
            status: 200,
            retry_after: None,
            body: json!({"id":"42","bot":false}),
        };
        assert_eq!(identity_of(&user), Identity::Unavailable);
        let denied = Answer::Got {
            status: 401,
            retry_after: None,
            body: Value::Null,
        };
        assert_eq!(identity_of(&denied), Identity::Rejected);

        let sent = |status, body| {
            sent_of(&Answer::Got {
                status,
                retry_after: None,
                body,
            })
        };
        assert_eq!(sent(200, json!({"id":"7"})), Sent::Delivered("7".into()));
        assert_eq!(sent(429, json!({"retry_after": 1.2})), Sent::RateLimited(2));
        assert_eq!(
            sent(403, json!({})),
            Sent::Rejected(403, "recipient_unavailable")
        );
        assert_eq!(sent(502, json!({})), Sent::Unknown(Some(502)));
        assert!(text_call(&creds(), "../x", "hi").is_none());
        assert_eq!(
            text_call(&creds(), "123", "hi").unwrap().body.unwrap()["allowed_mentions"],
            json!({"parse": []})
        );
    }
}
