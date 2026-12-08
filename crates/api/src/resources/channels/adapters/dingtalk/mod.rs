//! DingTalk (Cowork 21). **Not qualified.** The access token comes from
//! `POST /v1.0/oauth2/accessToken` (client ID + secret) and is the credential check (DingTalk has
//! no bot identity read). Text goes through the robot's one-to-one batch send, which answers with
//! a `processQueryKey`: that is **acceptance, not delivery**, so it is recorded as accepted and
//! reconciled, never counted as delivered.
//!
//! Interactive cards need a verified text fallback: when a card is refused the same content is
//! sent as plain text with a sign-in link ([`card_fallback`]).
//!
//! Inbound: the robot's HTTP callback, authenticated by the `timestamp` and `sign` headers
//! (base64 HMAC-SHA256 of `{timestamp}\n{secret}` keyed by the client secret). Streaming mode
//! (a long-lived socket) is not implemented at this build.
use super::{
    Answer, Call, Creds, Identity, Inbound, Refusal, Role, Sent, Verdict, clean, fresh, header,
    header_safe, opaque, same_secret,
};
use axum::http::HeaderMap;
use base64::Engine;
use serde_json::{Value, json};

pub(in crate::resources::channels) fn token_call(creds: &Creds) -> Option<Call> {
    let key = creds.get(Role::ClientId).filter(|s| header_safe(s))?;
    let secret = creds.get(Role::ClientSecret).filter(|s| header_safe(s))?;
    Some(Call {
        post: true,
        path: "/v1.0/oauth2/accessToken".into(),
        headers: vec![],
        body: Some(json!({"appKey": key, "appSecret": secret})),
    })
}

pub(in crate::resources::channels) fn token_of(a: &Answer) -> Result<String, Identity> {
    match a {
        Answer::Got {
            status: 200, body, ..
        } => body["accessToken"]
            .as_str()
            .filter(|t| header_safe(t))
            .map(str::to_owned)
            .ok_or(Identity::Unavailable),
        Answer::Got {
            status: 400 | 401 | 403,
            ..
        } => Err(Identity::Rejected),
        _ => Err(Identity::Unavailable),
    }
}

/// A granted token identifies the app by its client ID.
pub(in crate::resources::channels) fn identity_of_grant(creds: &Creds) -> Identity {
    match creds.get(Role::ClientId) {
        Some(id) => Identity::Account {
            account: id.to_owned(),
            actor: None,
            display: None,
        },
        None => Identity::Unavailable,
    }
}

fn batch(creds: &Creds, token: &str, user: &str, key: &str, param: Value) -> Option<Call> {
    Some(Call {
        post: true,
        path: "/v1.0/robot/oToMessages/batchSend".into(),
        headers: vec![("x-acs-dingtalk-access-token", token.to_owned())],
        body: Some(json!({
            "robotCode": creds.get(Role::ClientId)?,
            "userIds": [user],
            "msgKey": key,
            "msgParam": param.to_string(),
        })),
    })
}

pub(in crate::resources::channels) fn text_call(
    creds: &Creds,
    token: &str,
    conversation: &str,
    text: &str,
) -> Option<Call> {
    batch(
        creds,
        token,
        conversation,
        "sampleText",
        json!({"content": text}),
    )
}

/// An action card linking one authenticated record. Mounted by the delivery integration
/// (integrator-owned `bindings/delivery.rs`), which pairs it with [`card_fallback`].
#[allow(dead_code)]
pub(in crate::resources::channels) fn card_call(
    creds: &Creds,
    token: &str,
    user: &str,
    title: &str,
    text: &str,
    link: &str,
) -> Option<Call> {
    batch(
        creds,
        token,
        user,
        "sampleActionCard",
        json!({"title": title, "text": text, "singleTitle": "Open", "singleURL": link}),
    )
}

#[allow(dead_code)]
/// Whether a refused card is followed by its plain-text fallback. Only a definite refusal is:
/// an unknown or accepted outcome is reconciled first, so the person never gets both.
pub(in crate::resources::channels) fn card_fallback(card: &Sent) -> bool {
    matches!(card, Sent::Rejected(s, _) if *s != 401)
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
    let flow_limited = body["code"].as_str() == Some("Forbidden.AccessDenied.QpsLimitForApi");
    match *status {
        200 => {
            let invalid = body["invalidStaffIdList"]
                .as_array()
                .is_some_and(|l| !l.is_empty());
            match opaque(&body["processQueryKey"]) {
                _ if invalid => Sent::Rejected(403, "recipient_unavailable"),
                Some(k) => Sent::Accepted(k),
                None => Sent::Unknown(Some(200)),
            }
        }
        429 => Sent::RateLimited(retry_after.unwrap_or(30)),
        403 if flow_limited => Sent::RateLimited(retry_after.unwrap_or(30)),
        401 => Sent::Rejected(401, "token_rejected"),
        s @ 400..=499 => Sent::Rejected(s, super::reason(s)),
        s => Sent::Unknown(Some(s)),
    }
}

/// DingTalk's callback signature for a millisecond timestamp.
pub(in crate::resources::channels) fn sign(secret: &str, timestamp_ms: &str) -> String {
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret.as_bytes());
    let tag = ring::hmac::sign(&key, format!("{timestamp_ms}\n{secret}").as_bytes());
    base64::engine::general_purpose::STANDARD.encode(tag.as_ref())
}

pub(in crate::resources::channels) fn authenticate(
    h: &HeaderMap,
    raw: &[u8],
    creds: &Creds,
    now: i64,
) -> Result<Verdict, Refusal> {
    let secret = creds
        .get(Role::ClientSecret)
        .ok_or(Refusal::Unauthenticated)?;
    let ts = header(h, "timestamp").ok_or(Refusal::Unauthenticated)?;
    let given = header(h, "sign").ok_or(Refusal::Unauthenticated)?;
    let at = ts.parse::<i64>().map_err(|_| Refusal::Unauthenticated)? / 1000;
    if !fresh(at, now) || !same_secret(sign(secret, ts).as_bytes(), given.as_bytes()) {
        return Err(Refusal::Unauthenticated);
    }
    let body: Value = serde_json::from_slice(raw).map_err(|_| Refusal::Malformed)?;
    let event_id = opaque(&body["msgId"]).ok_or(Refusal::Malformed)?;
    if body["msgtype"].as_str() != Some("text") {
        return Ok(Verdict::Other(event_id));
    }
    Ok(Verdict::Message(Inbound {
        event_id,
        account: opaque(&body["chatbotCorpId"]),
        actor: opaque(&body["senderStaffId"])
            .or_else(|| opaque(&body["senderId"]))
            .ok_or(Refusal::Malformed)?,
        conversation: opaque(&body["conversationId"]).ok_or(Refusal::Malformed)?,
        // "1": one-to-one; "2": group.
        direct: body["conversationType"].as_str() == Some("1"),
        from_bot: false,
        text: body
            .pointer("/text/content")
            .and_then(Value::as_str)
            .and_then(|t| clean(t.trim(), 4000)),
        at: body["createAt"].as_i64().map(|ms| ms / 1000),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn creds() -> Creds {
        Creds::default()
            .with(Role::ClientId, "ding123")
            .with(Role::ClientSecret, "s3cret")
    }

    fn signed(ts_ms: i64) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            "timestamp",
            HeaderValue::from_str(&ts_ms.to_string()).unwrap(),
        );
        h.insert(
            "sign",
            HeaderValue::from_str(&sign("s3cret", &ts_ms.to_string())).unwrap(),
        );
        h
    }

    #[test]
    fn callbacks_are_signed_and_fresh() {
        let raw = br#"{"msgId":"m1","msgtype":"text","conversationId":"cid1","conversationType":"1",
            "senderStaffId":"staff1","chatbotCorpId":"ding_corp","text":{"content":" /status "},"createAt":1000000}"#;
        assert_eq!(
            authenticate(&signed(1_000_000), raw, &creds(), 1000),
            Ok(Verdict::Message(Inbound {
                event_id: "m1".into(),
                account: Some("ding_corp".into()),
                actor: "staff1".into(),
                conversation: "cid1".into(),
                direct: true,
                from_bot: false,
                text: Some("/status".into()),
                at: Some(1000),
            }))
        );
        assert_eq!(
            authenticate(&signed(1_000_000), raw, &creds(), 2000),
            Err(Refusal::Unauthenticated)
        );
        let mut forged = signed(1_000_000);
        forged.insert("sign", HeaderValue::from_static("AAAA"));
        assert_eq!(
            authenticate(&forged, raw, &creds(), 1000),
            Err(Refusal::Unauthenticated)
        );
    }

    #[test]
    fn a_batch_key_is_acceptance_not_delivery() {
        let got = |status, body: Value| Answer::Got {
            status,
            retry_after: None,
            body,
        };
        assert_eq!(
            sent_of(&got(200, json!({"processQueryKey":"pq1"}))),
            Sent::Accepted("pq1".into())
        );
        assert_eq!(
            sent_of(&got(
                200,
                json!({"processQueryKey":"pq1","invalidStaffIdList":["x"]})
            )),
            Sent::Rejected(403, "recipient_unavailable")
        );
        assert_eq!(
            sent_of(&got(
                403,
                json!({"code":"Forbidden.AccessDenied.QpsLimitForApi"})
            )),
            Sent::RateLimited(30)
        );
        assert_eq!(
            token_of(&got(200, json!({"accessToken":"at","expireIn":7200}))),
            Ok("at".into())
        );
        assert_eq!(token_of(&got(400, json!({}))), Err(Identity::Rejected));
    }

    #[test]
    fn only_a_definite_card_refusal_falls_back_to_text() {
        assert!(card_fallback(&Sent::Rejected(400, "provider_rejected")));
        assert!(!card_fallback(&Sent::Rejected(401, "token_rejected")));
        assert!(!card_fallback(&Sent::Accepted("k".into())));
        assert!(!card_fallback(&Sent::Unknown(None)));
        let card = card_call(&creds(), "at", "staff1", "Review", "x", "https://a/b").unwrap();
        assert_eq!(card.body.unwrap()["msgKey"], "sampleActionCard");
    }
}
