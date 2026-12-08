//! Slack (Cowork 21). **Not qualified.** Workspace identity comes from `auth.test`; text goes
//! through `chat.postMessage`; inbound uses the Events API, authenticated with the app's signing
//! secret (`v0=` HMAC-SHA256 over `v0:{timestamp}:{body}`, timestamp within five minutes).
//! Only a direct message (`channel_type = im`) from a person counts. Socket Mode and file upload
//! are not implemented at this build.
use super::{
    Answer, Call, Creds, Identity, Inbound, Refusal, Role, Sent, Verdict, clean, fresh, header,
    header_safe, opaque, reason,
};
use axum::http::HeaderMap;
use serde_json::{Value, json};

/// Bot tokens only (`xoxb-`); user and app-level tokens are never sent.
fn token(creds: &Creds) -> Option<&str> {
    creds
        .get(Role::BotToken)
        .filter(|t| t.starts_with("xoxb-") && header_safe(t))
}

pub(in crate::resources::channels) fn identity_call(creds: &Creds) -> Option<Call> {
    Some(Call {
        post: true,
        path: "/api/auth.test".into(),
        headers: vec![("authorization", format!("Bearer {}", token(creds)?))],
        body: None,
    })
}

pub(in crate::resources::channels) fn identity_of(a: &Answer) -> Identity {
    let Answer::Got { status, body, .. } = a else {
        return Identity::Unavailable;
    };
    if *status != 200 {
        return Identity::Unavailable;
    }
    match (body["ok"].as_bool(), body["error"].as_str()) {
        (Some(true), _) => match (opaque(&body["team_id"]), opaque(&body["user_id"])) {
            (Some(team), Some(user)) => Identity::Account {
                account: team,
                actor: Some(user),
                display: body["team"].as_str().and_then(|s| clean(s, 160)),
            },
            _ => Identity::Unavailable,
        },
        (
            Some(false),
            Some(
                "invalid_auth" | "not_authed" | "token_revoked" | "token_expired"
                | "account_inactive",
            ),
        ) => Identity::Rejected,
        _ => Identity::Unavailable,
    }
}

pub(in crate::resources::channels) fn text_call(
    creds: &Creds,
    conversation: &str,
    text: &str,
) -> Option<Call> {
    Some(Call {
        post: true,
        path: "/api/chat.postMessage".into(),
        headers: vec![("authorization", format!("Bearer {}", token(creds)?))],
        body: Some(json!({
            "channel": conversation,
            "text": text,
            "unfurl_links": false,
            "unfurl_media": false,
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
    if *status == 429 || body["error"].as_str() == Some("ratelimited") {
        return Sent::RateLimited(retry_after.unwrap_or(30));
    }
    match (*status, body["ok"].as_bool(), body["error"].as_str()) {
        (200, Some(true), _) => match (opaque(&body["channel"]), opaque(&body["ts"])) {
            // A Slack message is identified by its channel and timestamp.
            (Some(c), Some(ts)) => Sent::Delivered(format!("{c}:{ts}")),
            _ => Sent::Unknown(Some(200)),
        },
        (
            200,
            Some(false),
            Some("invalid_auth" | "not_authed" | "token_revoked" | "account_inactive"),
        ) => Sent::Rejected(401, "token_rejected"),
        (
            200,
            Some(false),
            Some("channel_not_found" | "not_in_channel" | "is_archived" | "user_not_found"),
        ) => Sent::Rejected(403, "recipient_unavailable"),
        (200, Some(false), Some(_)) => Sent::Rejected(400, "provider_rejected"),
        (s @ 400..=499, ..) => Sent::Rejected(s, reason(s)),
        (s, ..) => Sent::Unknown(Some(s)),
    }
}

/// The expected `X-Slack-Signature` for a body (how a stand-in or test signs one).
#[cfg(test)]
pub(in crate::resources::channels) fn signature(secret: &str, ts: &str, raw: &[u8]) -> String {
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret.as_bytes());
    let mut ctx = ring::hmac::Context::with_key(&key);
    ctx.update(b"v0:");
    ctx.update(ts.as_bytes());
    ctx.update(b":");
    ctx.update(raw);
    format!("v0={}", hex::encode(ctx.sign().as_ref()))
}

pub(in crate::resources::channels) fn authenticate(
    h: &HeaderMap,
    raw: &[u8],
    creds: &Creds,
    now: i64,
) -> Result<Verdict, Refusal> {
    let secret = creds
        .get(Role::SigningSecret)
        .ok_or(Refusal::Unauthenticated)?;
    let ts = header(h, "x-slack-request-timestamp").ok_or(Refusal::Unauthenticated)?;
    let given = header(h, "x-slack-signature")
        .and_then(|s| s.strip_prefix("v0="))
        .and_then(|s| hex::decode(s).ok())
        .ok_or(Refusal::Unauthenticated)?;
    let at: i64 = ts.parse().map_err(|_| Refusal::Unauthenticated)?;
    if !fresh(at, now) {
        return Err(Refusal::Unauthenticated);
    }
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret.as_bytes());
    let mut msg = Vec::with_capacity(raw.len() + 16);
    msg.extend_from_slice(b"v0:");
    msg.extend_from_slice(ts.as_bytes());
    msg.push(b':');
    msg.extend_from_slice(raw);
    ring::hmac::verify(&key, &msg, &given).map_err(|_| Refusal::Unauthenticated)?;
    let body: Value = serde_json::from_slice(raw).map_err(|_| Refusal::Malformed)?;
    read(&body).ok_or(Refusal::Malformed)
}

fn read(body: &Value) -> Option<Verdict> {
    match body["type"].as_str()? {
        "url_verification" => {
            let challenge = body["challenge"].as_str().filter(|c| c.len() <= 256)?;
            Some(Verdict::Handshake(json!({"challenge": challenge})))
        }
        "event_callback" => {
            let event_id = opaque(&body["event_id"])?;
            let e = &body["event"];
            // Edits, joins, bot posts and other subtypes are not commands.
            if e["type"].as_str() != Some("message") || e.get("subtype").is_some() {
                return Some(Verdict::Other(event_id));
            }
            Some(Verdict::Message(Inbound {
                event_id,
                account: opaque(&body["team_id"]),
                actor: opaque(&e["user"])?,
                conversation: opaque(&e["channel"])?,
                direct: e["channel_type"].as_str() == Some("im"),
                from_bot: e.get("bot_id").is_some(),
                text: e["text"].as_str().and_then(|t| clean(t, 4000)),
                at: body["event_time"].as_i64(),
            }))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    const SECRET: &str = "8f742231b10e8888abcd99yyyzzz85a5";

    fn creds() -> Creds {
        Creds::default()
            .with(Role::BotToken, "xoxb-1-2-abc")
            .with(Role::SigningSecret, SECRET)
    }

    fn signed(raw: &[u8], ts: i64) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            "x-slack-request-timestamp",
            HeaderValue::from_str(&ts.to_string()).unwrap(),
        );
        h.insert(
            "x-slack-signature",
            HeaderValue::from_str(&signature(SECRET, &ts.to_string(), raw)).unwrap(),
        );
        h
    }

    #[test]
    fn signature_matches_slacks_documented_example() {
        // https://api.slack.com/authentication/verifying-requests-from-slack
        let body = b"token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c";
        assert_eq!(
            signature(SECRET, "1531420618", body),
            "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503"
        );
    }

    #[test]
    fn url_verification_answers_the_challenge() {
        let raw = br#"{"type":"url_verification","token":"t","challenge":"3eZbrw1aB"}"#;
        assert_eq!(
            authenticate(&signed(raw, 1000), raw, &creds(), 1000),
            Ok(Verdict::Handshake(json!({"challenge":"3eZbrw1aB"})))
        );
    }

    #[test]
    fn forged_stale_or_unsigned_requests_are_refused() {
        let raw = br#"{"type":"url_verification","challenge":"x"}"#;
        let mut h = signed(raw, 1000);
        assert_eq!(
            authenticate(&h, b"{}", &creds(), 1000),
            Err(Refusal::Unauthenticated)
        );
        assert_eq!(
            authenticate(&h, raw, &creds(), 1000 + 301),
            Err(Refusal::Unauthenticated)
        );
        h.remove("x-slack-signature");
        assert_eq!(
            authenticate(&h, raw, &creds(), 1000),
            Err(Refusal::Unauthenticated)
        );
        let other = Creds::default().with(Role::SigningSecret, "another-secret");
        assert_eq!(
            authenticate(&signed(raw, 1000), raw, &other, 1000),
            Err(Refusal::Unauthenticated)
        );
    }

    #[test]
    fn direct_messages_are_read_with_workspace_scope() {
        let raw = br#"{"type":"event_callback","team_id":"T1","event_id":"Ev1","event_time":1000,
            "event":{"type":"message","channel_type":"im","user":"U1","channel":"D1","text":"pair x"}}"#;
        let v = authenticate(&signed(raw, 1000), raw, &creds(), 1000).unwrap();
        assert_eq!(
            v,
            Verdict::Message(Inbound {
                event_id: "Ev1".into(),
                account: Some("T1".into()),
                actor: "U1".into(),
                conversation: "D1".into(),
                direct: true,
                from_bot: false,
                text: Some("pair x".into()),
                at: Some(1000),
            })
        );
        let edit = br#"{"type":"event_callback","event_id":"Ev2","event":{"type":"message","subtype":"message_changed"}}"#;
        assert_eq!(
            authenticate(&signed(edit, 1000), edit, &creds(), 1000),
            Ok(Verdict::Other("Ev2".into()))
        );
    }

    #[test]
    fn identity_and_sends_are_classified() {
        let ok = Answer::Got {
            status: 200,
            retry_after: None,
            body: json!({"ok":true,"team_id":"T1","team":"Acme","user_id":"UB"}),
        };
        assert_eq!(
            identity_of(&ok),
            Identity::Account {
                account: "T1".into(),
                actor: Some("UB".into()),
                display: Some("Acme".into())
            }
        );
        let bad = Answer::Got {
            status: 200,
            retry_after: None,
            body: json!({"ok":false,"error":"invalid_auth"}),
        };
        assert_eq!(identity_of(&bad), Identity::Rejected);
        assert_eq!(identity_of(&Answer::Unreached), Identity::Unavailable);
        assert!(identity_call(&Creds::default().with(Role::BotToken, "xapp-1")).is_none());

        let sent = |status, body| {
            sent_of(&Answer::Got {
                status,
                retry_after: Some(7),
                body,
            })
        };
        assert_eq!(
            sent(200, json!({"ok":true,"channel":"D1","ts":"1.2"})),
            Sent::Delivered("D1:1.2".into())
        );
        assert_eq!(sent(200, json!({"ok":true})), Sent::Unknown(Some(200)));
        assert_eq!(sent(429, Value::Null), Sent::RateLimited(7));
        assert_eq!(
            sent(200, json!({"ok":false,"error":"token_revoked"})),
            Sent::Rejected(401, "token_rejected")
        );
        assert_eq!(
            sent(200, json!({"ok":false,"error":"channel_not_found"})),
            Sent::Rejected(403, "recipient_unavailable")
        );
        assert_eq!(sent(503, Value::Null), Sent::Unknown(Some(503)));
    }

    #[test]
    fn text_calls_disable_unfurling() {
        let c = text_call(&creds(), "D1", "hi").unwrap();
        assert_eq!(c.path, "/api/chat.postMessage");
        assert_eq!(c.body.as_ref().unwrap()["unfurl_links"], false);
    }
}
