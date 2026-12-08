//! Lark / Feishu (Cowork 21). **Not qualified.** The tenant access token comes from
//! `auth/v3/tenant_access_token/internal` (app ID + secret); the bot's identity from
//! `bot/v3/info`; text from `im/v1/messages?receive_id_type=chat_id`.
//!
//! Inbound: event schema 2.0, authenticated by the app's verification token in `header.token`
//! (and the v1 `url_verification` challenge by its `token`). Tenant scope is the event's
//! `tenant_key`. An encrypted body (`{"encrypt": …}`, sent when an Encrypt Key is configured) is
//! refused as unsupported: this build has no AES-256-CBC decryption.
use super::{
    Answer, Call, Creds, Identity, Inbound, Refusal, Role, Sent, Verdict, clean, fresh,
    header_safe, opaque, same_secret,
};
use serde_json::{Value, json};

pub(in crate::resources::channels) fn token_call(creds: &Creds) -> Option<Call> {
    let id = creds.get(Role::AppId).filter(|s| header_safe(s))?;
    let secret = creds.get(Role::AppSecret).filter(|s| header_safe(s))?;
    Some(Call {
        post: true,
        path: "/open-apis/auth/v3/tenant_access_token/internal".into(),
        headers: vec![],
        body: Some(json!({"app_id": id, "app_secret": secret})),
    })
}

pub(in crate::resources::channels) fn token_of(a: &Answer) -> Result<String, Identity> {
    match a {
        Answer::Got { body, .. } => match body["code"].as_i64() {
            Some(0) => body["tenant_access_token"]
                .as_str()
                .filter(|t| header_safe(t))
                .map(str::to_owned)
                .ok_or(Identity::Unavailable),
            // Invalid app ID or secret.
            Some(10003 | 10014 | 99991663 | 99991664) => Err(Identity::Rejected),
            _ => Err(Identity::Unavailable),
        },
        _ => Err(Identity::Unavailable),
    }
}

pub(in crate::resources::channels) fn identity_call(token: &str) -> Option<Call> {
    Some(Call {
        post: false,
        path: "/open-apis/bot/v3/info".into(),
        headers: vec![("authorization", format!("Bearer {token}"))],
        body: None,
    })
}

pub(in crate::resources::channels) fn identity_of(a: &Answer, creds: &Creds) -> Identity {
    let Answer::Got {
        status: 200, body, ..
    } = a
    else {
        return Identity::Unavailable;
    };
    match (body["code"].as_i64(), creds.get(Role::AppId)) {
        (Some(0), Some(app)) => Identity::Account {
            account: app.to_owned(),
            actor: opaque(&body["bot"]["open_id"]),
            display: body["bot"]["app_name"].as_str().and_then(|s| clean(s, 160)),
        },
        (Some(99991663 | 99991668), _) => Identity::Rejected,
        _ => Identity::Unavailable,
    }
}

pub(in crate::resources::channels) fn text_call(
    token: &str,
    conversation: &str,
    text: &str,
) -> Option<Call> {
    Some(Call {
        post: true,
        path: "/open-apis/im/v1/messages?receive_id_type=chat_id".into(),
        headers: vec![("authorization", format!("Bearer {token}"))],
        body: Some(json!({
            "receive_id": conversation,
            "msg_type": "text",
            "content": json!({"text": text}).to_string(),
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
    match (body["code"].as_i64(), *status) {
        (Some(0), 200) => {
            opaque(&body["data"]["message_id"]).map_or(Sent::Unknown(Some(200)), Sent::Delivered)
        }
        (Some(99991400), _) | (_, 429) => Sent::RateLimited(retry_after.unwrap_or(30)),
        (Some(99991663 | 99991668 | 99991661), _) => Sent::Rejected(401, "token_rejected"),
        // Bot not in the chat, chat not found, or the user is out of the app's range.
        (Some(230002 | 230001 | 230013), _) => Sent::Rejected(403, "recipient_unavailable"),
        (_, s @ 500..=599) => Sent::Unknown(Some(s)),
        (Some(_), s) => Sent::Rejected(s.max(400), "provider_rejected"),
        (None, s) => Sent::Unknown(Some(s)),
    }
}

pub(in crate::resources::channels) fn authenticate(
    raw: &[u8],
    creds: &Creds,
    now: i64,
) -> Result<Verdict, Refusal> {
    let expected = creds
        .get(Role::VerificationToken)
        .ok_or(Refusal::Unauthenticated)?;
    let body: Value = serde_json::from_slice(raw).map_err(|_| Refusal::Unauthenticated)?;
    if body.get("encrypt").is_some() {
        return Err(Refusal::Unsupported("payload_decryption_not_implemented"));
    }
    let given = body
        .pointer("/header/token")
        .or_else(|| body.get("token"))
        .and_then(Value::as_str)
        .ok_or(Refusal::Unauthenticated)?;
    if !same_secret(given.as_bytes(), expected.as_bytes()) {
        return Err(Refusal::Unauthenticated);
    }
    if body["type"].as_str() == Some("url_verification") {
        let challenge = body["challenge"]
            .as_str()
            .filter(|c| c.len() <= 256)
            .ok_or(Refusal::Malformed)?;
        return Ok(Verdict::Handshake(json!({"challenge": challenge})));
    }
    if body["schema"].as_str() != Some("2.0") {
        return Err(Refusal::Malformed);
    }
    let h = &body["header"];
    let event_id = opaque(&h["event_id"]).ok_or(Refusal::Malformed)?;
    // `create_time` is in milliseconds.
    let at = h["create_time"]
        .as_str()
        .and_then(|s| s.parse::<i64>().ok())
        .map(|ms| ms / 1000);
    if at.is_some_and(|t| !fresh(t, now)) {
        return Err(Refusal::Unauthenticated);
    }
    if h["event_type"].as_str() != Some("im.message.receive_v1") {
        return Ok(Verdict::Other(event_id));
    }
    let e = &body["event"];
    let m = &e["message"];
    let text = (m["message_type"].as_str() == Some("text"))
        .then(|| m["content"].as_str())
        .flatten()
        .and_then(|c| serde_json::from_str::<Value>(c).ok())
        .and_then(|c| c["text"].as_str().and_then(|t| clean(t, 4000)));
    Ok(Verdict::Message(Inbound {
        event_id,
        account: opaque(&h["tenant_key"]),
        actor: e
            .pointer("/sender/sender_id/open_id")
            .and_then(opaque)
            .ok_or(Refusal::Malformed)?,
        conversation: opaque(&m["chat_id"]).ok_or(Refusal::Malformed)?,
        direct: m["chat_type"].as_str() == Some("p2p"),
        from_bot: e.pointer("/sender/sender_type").and_then(Value::as_str) != Some("user"),
        text,
        at,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn creds() -> Creds {
        Creds::default()
            .with(Role::AppId, "cli_a1")
            .with(Role::AppSecret, "sec")
            .with(Role::VerificationToken, "vtok")
    }

    #[test]
    fn challenges_need_the_verification_token() {
        let ok = br#"{"type":"url_verification","token":"vtok","challenge":"c1"}"#;
        assert_eq!(
            authenticate(ok, &creds(), 0),
            Ok(Verdict::Handshake(json!({"challenge":"c1"})))
        );
        let bad = br#"{"type":"url_verification","token":"nope","challenge":"c1"}"#;
        assert_eq!(
            authenticate(bad, &creds(), 0),
            Err(Refusal::Unauthenticated)
        );
        let enc = br#"{"encrypt":"abc"}"#;
        assert_eq!(
            authenticate(enc, &creds(), 0),
            Err(Refusal::Unsupported("payload_decryption_not_implemented"))
        );
    }

    #[test]
    fn messages_carry_tenant_scope() {
        let raw =
            br#"{"schema":"2.0","header":{"event_id":"e1","token":"vtok","create_time":"1000000",
            "event_type":"im.message.receive_v1","tenant_key":"tk1","app_id":"cli_a1"},
            "event":{"sender":{"sender_id":{"open_id":"ou_1"},"sender_type":"user"},
            "message":{"message_id":"om_1","chat_id":"oc_1","chat_type":"p2p","message_type":"text",
            "content":"{\"text\":\"/status\"}"}}}"#;
        assert_eq!(
            authenticate(raw, &creds(), 1000),
            Ok(Verdict::Message(Inbound {
                event_id: "e1".into(),
                account: Some("tk1".into()),
                actor: "ou_1".into(),
                conversation: "oc_1".into(),
                direct: true,
                from_bot: false,
                text: Some("/status".into()),
                at: Some(1000),
            }))
        );
        assert_eq!(
            authenticate(raw, &creds(), 5000),
            Err(Refusal::Unauthenticated)
        );
        let other = br#"{"schema":"2.0","header":{"event_id":"e2","token":"vtok","event_type":"im.chat.updated_v1"}}"#;
        assert_eq!(
            authenticate(other, &creds(), 0),
            Ok(Verdict::Other("e2".into()))
        );
    }

    #[test]
    fn tokens_identity_and_sends_are_classified() {
        let got = |status, body: Value| Answer::Got {
            status,
            retry_after: None,
            body,
        };
        assert_eq!(
            token_of(&got(200, json!({"code":0,"tenant_access_token":"t-1"}))),
            Ok("t-1".into())
        );
        assert_eq!(
            token_of(&got(200, json!({"code":10014}))),
            Err(Identity::Rejected)
        );
        assert!(matches!(
            identity_of(&got(200, json!({"code":0,"bot":{"open_id":"ou_b","app_name":"Acme"}})), &creds()),
            Identity::Account { account, .. } if account == "cli_a1"
        ));
        assert_eq!(
            sent_of(&got(200, json!({"code":0,"data":{"message_id":"om_9"}}))),
            Sent::Delivered("om_9".into())
        );
        assert_eq!(
            sent_of(&got(400, json!({"code":230002}))),
            Sent::Rejected(403, "recipient_unavailable")
        );
        assert_eq!(
            sent_of(&got(400, json!({"code":99991400}))),
            Sent::RateLimited(30)
        );
        assert_eq!(sent_of(&got(502, Value::Null)), Sent::Unknown(Some(502)));
        let call = text_call("t-1", "oc_1", "hi").unwrap();
        assert_eq!(call.body.unwrap()["content"], "{\"text\":\"hi\"}");
    }
}
