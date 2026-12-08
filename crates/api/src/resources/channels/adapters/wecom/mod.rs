//! Corporate WeCom (企业微信, Cowork 21/21b). **Not qualified**, and separate from personal
//! WeChat: connecting a WeCom app connects no WeChat account, and no WeCom result is evidence
//! about WeChat.
//!
//! Organizational identity (ADR-0248): a company channel account is **one corporation and one
//! application (agent)**. Its external account ID is `{corpId}/{agentId}`, confirmed by the
//! token grant and by `agent/get` answering for exactly the configured agent. A person is the
//! corporate member ID (`userid`) the provider states in an authenticated, decrypted callback for
//! that corporation and agent; their permitted direct destination is the same member ID through
//! that application. Display names, e-mail addresses, departments or a same-looking ID in another
//! corporation never map to a member.
//!
//! Outbound: `gettoken` (corp ID + app secret), `agent/get` for the app's identity, and
//! `message/send` for text. A send is delivered only with `errcode = 0`, a `msgid` and no
//! rejected recipients; a removed member or a recipient outside the app's visible range is a
//! definitive refusal.
//!
//! Inbound callbacks are AES-256-CBC encrypted ([`crypto`]). The URL verification handshake
//! (`GET` with `echostr`) and every message are checked in this order: `msg_signature`,
//! freshness, authenticated decryption, the receiver corporation, then (by the ingress) the
//! target agent and replay.
mod crypto;
mod xml;

use super::{
    Answer, Call, Creds, Identity, Inbound, Refusal, Role, Sent, Verdict, clean, fresh,
    header_safe, opaque,
};
use serde_json::json;

/// The external account ID of a corporation's application (ADR-0248).
pub(in crate::resources::channels) fn account_id(corp: &str, agent: &str) -> String {
    format!("{corp}/{agent}")
}

fn agent_of(creds: &Creds) -> Option<&str> {
    creds
        .get(Role::AgentId)
        .filter(|a| (1..=12).contains(&a.len()) && a.bytes().all(|b| b.is_ascii_digit()))
}

fn query_safe(s: &str) -> bool {
    header_safe(s)
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.~".contains(&b))
}

pub(in crate::resources::channels) fn token_call(creds: &Creds) -> Option<Call> {
    let corp = creds.get(Role::CorpId).filter(|s| query_safe(s))?;
    let secret = creds.get(Role::CorpSecret).filter(|s| query_safe(s))?;
    Some(Call {
        post: false,
        path: format!("/cgi-bin/gettoken?corpid={corp}&corpsecret={secret}"),
        headers: vec![],
        body: None,
    })
}

/// WeCom answers HTTP 200 with an `errcode`; 40001/40013/40091/42001 mean bad credentials.
pub(in crate::resources::channels) fn token_of(a: &Answer) -> Result<String, Identity> {
    match a {
        Answer::Got {
            status: 200, body, ..
        } => match body["errcode"].as_i64() {
            Some(0) => body["access_token"]
                .as_str()
                .filter(|t| query_safe(t))
                .map(str::to_owned)
                .ok_or(Identity::Unavailable),
            Some(40001 | 40013 | 40091 | 42001 | 40056) => Err(Identity::Rejected),
            _ => Err(Identity::Unavailable),
        },
        _ => Err(Identity::Unavailable),
    }
}

pub(in crate::resources::channels) fn identity_call(creds: &Creds, token: &str) -> Option<Call> {
    let agent = agent_of(creds)?;
    Some(Call {
        post: false,
        path: format!("/cgi-bin/agent/get?access_token={token}&agentid={agent}"),
        headers: vec![],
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
    match (
        body["errcode"].as_i64(),
        creds.get(Role::CorpId),
        agent_of(creds),
    ) {
        // The grant was for this corporation; the agent read must name exactly the configured
        // application, or these credentials belong to another app.
        (Some(0), Some(corp), Some(agent)) => match opaque(&body["agentid"]) {
            Some(read) if read == agent => Identity::Account {
                account: account_id(corp, agent),
                actor: Some(read),
                display: body["name"].as_str().and_then(|s| clean(s, 160)),
            },
            Some(_) => Identity::Rejected,
            None => Identity::Unavailable,
        },
        (Some(40001 | 40014 | 42001 | 60011 | 301002), ..) => Identity::Rejected,
        _ => Identity::Unavailable,
    }
}

pub(in crate::resources::channels) fn text_call(
    creds: &Creds,
    token: &str,
    conversation: &str,
    text: &str,
) -> Option<Call> {
    let agent: i64 = agent_of(creds)?.parse().ok()?;
    Some(Call {
        post: true,
        path: format!("/cgi-bin/message/send?access_token={token}"),
        headers: vec![],
        body: Some(json!({
            "touser": conversation,
            "msgtype": "text",
            "agentid": agent,
            "text": {"content": text},
            "safe": 0,
        })),
    })
}

pub(in crate::resources::channels) fn sent_of(a: &Answer) -> Sent {
    let Answer::Got { status, body, .. } = a else {
        return Sent::Unknown(None);
    };
    if *status != 200 {
        return match *status {
            429 => Sent::RateLimited(60),
            s @ 400..=499 => Sent::Rejected(s, super::reason(s)),
            s => Sent::Unknown(Some(s)),
        };
    }
    let refused = [
        "invaliduser",
        "invalidparty",
        "invalidtag",
        "unlicenseduser",
    ]
    .iter()
    .any(|k| body[*k].as_str().is_some_and(|s| !s.is_empty()));
    match body["errcode"].as_i64() {
        Some(0) if refused => Sent::Rejected(403, "recipient_unavailable"),
        Some(0) => opaque(&body["msgid"]).map_or(Sent::Unknown(Some(200)), Sent::Delivered),
        // API frequency limits.
        Some(45009 | 45033 | 45047) => Sent::RateLimited(60),
        Some(40001 | 40014 | 42001) => Sent::Rejected(401, "token_rejected"),
        Some(81013 | 60111 | 60020) => Sent::Rejected(403, "recipient_unavailable"),
        Some(-1) | None => Sent::Unknown(Some(200)),
        Some(_) => Sent::Rejected(400, "provider_rejected"),
    }
}

/// WeCom's `msg_signature`: hex SHA-1 of the four values sorted and concatenated.
pub(in crate::resources::channels) fn signature(
    token: &str,
    timestamp: &str,
    nonce: &str,
    encrypted: &str,
) -> String {
    let mut parts = [token, timestamp, nonce, encrypted];
    parts.sort_unstable();
    hex::encode(ring::digest::digest(
        &ring::digest::SHA1_FOR_LEGACY_USE_ONLY,
        parts.concat().as_bytes(),
    ))
}

/// One query parameter, percent-decoded; refused when repeated, empty or long.
fn param(query: &str, name: &str) -> Option<String> {
    let mut found = url::form_urlencoded::parse(query.as_bytes()).filter(|(k, _)| k == name);
    let (_, v) = found.next()?;
    if found.next().is_some() || v.is_empty() || v.len() > 1024 {
        return None;
    }
    Some(v.into_owned())
}

/// Check a callback's `msg_signature` over `encrypted` and its freshness.
fn signed(query: Option<&str>, encrypted: &str, creds: &Creds, now: i64) -> Result<(), Refusal> {
    let token = creds
        .get(Role::CallbackToken)
        .ok_or(Refusal::Unauthenticated)?;
    let q = query.ok_or(Refusal::Unauthenticated)?;
    let (sig, ts, nonce) = (
        param(q, "msg_signature").ok_or(Refusal::Unauthenticated)?,
        param(q, "timestamp").ok_or(Refusal::Unauthenticated)?,
        param(q, "nonce").ok_or(Refusal::Unauthenticated)?,
    );
    let at: i64 = ts.parse().map_err(|_| Refusal::Unauthenticated)?;
    let expected = signature(token, &ts, &nonce, encrypted);
    if !fresh(at, now) || !super::same_secret(expected.as_bytes(), sig.as_bytes()) {
        return Err(Refusal::Unauthenticated);
    }
    Ok(())
}

/// Decrypt for this account: the receiver must be the configured corporation.
fn open(encrypted: &str, creds: &Creds) -> Result<String, Refusal> {
    let corp = creds.get(Role::CorpId).ok_or(Refusal::Unauthenticated)?;
    let key = creds
        .get(Role::EncodingAesKey)
        .ok_or(Refusal::Unauthenticated)?;
    let plain = crypto::decrypt(key, encrypted).ok_or(Refusal::Unauthenticated)?;
    if !super::same_secret(plain.receiver.as_bytes(), corp.as_bytes()) {
        // Encrypted for another corporation.
        return Err(Refusal::Unauthenticated);
    }
    Ok(plain.message)
}

/// The URL verification handshake (`GET …?msg_signature&timestamp&nonce&echostr`): the
/// decrypted `echostr`, to be answered as plain text.
pub(in crate::resources::channels) fn verify_url(
    query: Option<&str>,
    creds: &Creds,
    now: i64,
) -> Result<String, Refusal> {
    let echo = query
        .and_then(|q| param(q, "echostr"))
        .ok_or(Refusal::Unauthenticated)?;
    signed(query, &echo, creds, now)?;
    let msg = open(&echo, creds)?;
    clean(&msg, 256)
        .filter(|m| m == &msg)
        .ok_or(Refusal::Malformed)
}

pub(in crate::resources::channels) fn authenticate(
    query: Option<&str>,
    raw: &[u8],
    creds: &Creds,
    now: i64,
) -> Result<Verdict, Refusal> {
    let outer = std::str::from_utf8(raw)
        .ok()
        .and_then(xml::fields)
        .ok_or(Refusal::Unauthenticated)?;
    let encrypted = outer
        .get("Encrypt")
        .cloned()
        .flatten()
        .ok_or(Refusal::Unauthenticated)?;
    signed(query, &encrypted, creds, now)?;
    let msg = open(&encrypted, creds)?;
    let f = xml::fields(&msg).ok_or(Refusal::Malformed)?;
    let get = |k: &str| f.get(k).cloned().flatten();
    let corp = creds.get(Role::CorpId).ok_or(Refusal::Unauthenticated)?;
    // The decrypted message must also address this corporation.
    if get("ToUserName").as_deref() != Some(corp) {
        return Err(Refusal::Unauthenticated);
    }
    let member = get("FromUserName")
        .and_then(|s| opaque(&json!(s)))
        .ok_or(Refusal::Malformed)?;
    let at = get("CreateTime").and_then(|s| s.parse::<i64>().ok());
    let agent = get("AgentID").unwrap_or_default();
    match get("MsgType").as_deref() {
        Some("text") => {
            let event_id = get("MsgId")
                .and_then(|s| opaque(&json!(s)))
                .ok_or(Refusal::Malformed)?;
            Ok(Verdict::Message(Inbound {
                event_id,
                // Compared with the account's `{corpId}/{agentId}`: another application of the
                // same corporation is another account.
                account: Some(account_id(corp, &agent)),
                actor: member.clone(),
                // An application message is one-to-one: the member's own direct destination.
                conversation: member,
                direct: true,
                from_bot: false,
                text: get("Content").and_then(|t| clean(&t, 4000)),
                at,
            }))
        }
        Some(_) => {
            let id = match get("MsgId") {
                Some(id) => id,
                None => format!(
                    "event:{member}:{}:{}",
                    get("CreateTime").unwrap_or_default(),
                    get("Event").unwrap_or_default()
                ),
            };
            opaque(&json!(id))
                .map(Verdict::Other)
                .ok_or(Refusal::Malformed)
        }
        None => Err(Refusal::Malformed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const KEY: &str = "jWmYm7qr5nMoAUwZRjGtBxmz3KA1tkAj3ykkR6q2B2C";

    fn creds() -> Creds {
        Creds::default()
            .with(Role::CorpId, "ww123")
            .with(Role::AgentId, "1000002")
            .with(Role::CorpSecret, "s3cr3t")
            .with(Role::CallbackToken, "tok")
            .with(Role::EncodingAesKey, KEY)
    }

    fn message(to: &str, agent: &str, from: &str, text: &str, msg_id: &str) -> String {
        format!(
            "<xml><ToUserName><![CDATA[{to}]]></ToUserName><FromUserName><![CDATA[{from}]]></FromUserName>\
             <CreateTime>1000</CreateTime><MsgType><![CDATA[text]]></MsgType>\
             <Content><![CDATA[{text}]]></Content><MsgId>{msg_id}</MsgId><AgentID>{agent}</AgentID></xml>"
        )
    }

    /// A callback body and query as WeCom sends them.
    fn callback(inner: &str, receiver: &str, ts: i64) -> (String, Vec<u8>) {
        let enc = crypto::encrypt(KEY, inner, receiver, [5u8; 16]);
        let sig = signature("tok", &ts.to_string(), "n1", &enc);
        let body = format!(
            "<xml><ToUserName><![CDATA[{receiver}]]></ToUserName><AgentID><![CDATA[1000002]]></AgentID>\
             <Encrypt><![CDATA[{enc}]]></Encrypt></xml>"
        );
        (
            format!("msg_signature={sig}&timestamp={ts}&nonce=n1"),
            body.into_bytes(),
        )
    }

    #[test]
    fn signature_sorts_before_hashing() {
        let a = signature("tok", "1", "n", "enc");
        assert_eq!(a, signature("enc", "n", "tok", "1"));
        assert_eq!(a.len(), 40);
        assert_ne!(a, signature("tok", "2", "n", "enc"));
    }

    #[test]
    fn decrypted_messages_name_the_corporate_member_and_application() {
        let (q, body) = callback(
            &message("ww123", "1000002", "zhangsan", "pair x", "77"),
            "ww123",
            1000,
        );
        assert_eq!(
            authenticate(Some(&q), &body, &creds(), 1000),
            Ok(Verdict::Message(Inbound {
                event_id: "77".into(),
                account: Some("ww123/1000002".into()),
                actor: "zhangsan".into(),
                conversation: "zhangsan".into(),
                direct: true,
                from_bot: false,
                text: Some("pair x".into()),
                at: Some(1000),
            }))
        );
        // Same corporation, another application: read, then refused by account comparison.
        let (q, body) = callback(
            &message("ww123", "1000009", "zhangsan", "hi", "78"),
            "ww123",
            1000,
        );
        let Ok(Verdict::Message(m)) = authenticate(Some(&q), &body, &creds(), 1000) else {
            panic!("expected a message");
        };
        assert_eq!(m.account.as_deref(), Some("ww123/1000009"));
    }

    #[test]
    fn forged_stale_foreign_or_undecryptable_callbacks_are_refused() {
        let inner = message("ww123", "1000002", "zhangsan", "hi", "1");
        let (q, body) = callback(&inner, "ww123", 1000);
        // Forged signature, stale timestamp, missing query.
        let forged = q.replace("msg_signature=", "msg_signature=00");
        assert_eq!(
            authenticate(Some(&forged), &body, &creds(), 1000),
            Err(Refusal::Unauthenticated)
        );
        assert_eq!(
            authenticate(Some(&q), &body, &creds(), 2000),
            Err(Refusal::Unauthenticated)
        );
        assert_eq!(
            authenticate(None, &body, &creds(), 1000),
            Err(Refusal::Unauthenticated)
        );
        // Encrypted for another corporation (receiver ID), even with a valid signature.
        let (q2, body2) = callback(&inner, "wwother", 1000);
        assert_eq!(
            authenticate(Some(&q2), &body2, &creds(), 1000),
            Err(Refusal::Unauthenticated)
        );
        // Addressed inside to another corporation.
        let (q3, body3) = callback(
            &message("wwother", "1000002", "u", "hi", "2"),
            "ww123",
            1000,
        );
        assert_eq!(
            authenticate(Some(&q3), &body3, &creds(), 1000),
            Err(Refusal::Unauthenticated)
        );
        // Another EncodingAESKey cannot read it.
        let other = Creds::default()
            .with(Role::CorpId, "ww123")
            .with(Role::CallbackToken, "tok")
            .with(
                Role::EncodingAesKey,
                "AAAAm7qr5nMoAUwZRjGtBxmz3KA1tkAj3ykkR6q2B2C",
            );
        assert_eq!(
            authenticate(Some(&q), &body, &other, 1000),
            Err(Refusal::Unauthenticated)
        );
        // Duplicated query parameters are not guessed between.
        let dup = format!("{q}&timestamp=1000");
        assert_eq!(
            authenticate(Some(&dup), &body, &creds(), 1000),
            Err(Refusal::Unauthenticated)
        );
    }

    #[test]
    fn events_are_recorded_by_identity_not_read_as_messages() {
        let inner = "<xml><ToUserName>ww123</ToUserName><FromUserName>lisi</FromUserName>\
            <CreateTime>1000</CreateTime><MsgType>event</MsgType><Event>enter_agent</Event>\
            <AgentID>1000002</AgentID></xml>";
        let (q, body) = callback(inner, "ww123", 1000);
        assert_eq!(
            authenticate(Some(&q), &body, &creds(), 1000),
            Ok(Verdict::Other("event:lisi:1000:enter_agent".into()))
        );
    }

    #[test]
    fn url_verification_returns_the_decrypted_echo() {
        let enc = crypto::encrypt(KEY, "1616140317555161061", "ww123", [9u8; 16]);
        let sig = signature("tok", "1000", "n2", &enc);
        let echo: String = url::form_urlencoded::byte_serialize(enc.as_bytes()).collect();
        let q = format!("msg_signature={sig}&timestamp=1000&nonce=n2&echostr={echo}");
        assert_eq!(
            verify_url(Some(&q), &creds(), 1000),
            Ok("1616140317555161061".into())
        );
        assert_eq!(
            verify_url(Some(&q), &creds(), 5000),
            Err(Refusal::Unauthenticated)
        );
        let foreign = crypto::encrypt(KEY, "1", "wwother", [9u8; 16]);
        let sig = signature("tok", "1000", "n2", &foreign);
        let echo: String = url::form_urlencoded::byte_serialize(foreign.as_bytes()).collect();
        let q = format!("msg_signature={sig}&timestamp=1000&nonce=n2&echostr={echo}");
        assert_eq!(
            verify_url(Some(&q), &creds(), 1000),
            Err(Refusal::Unauthenticated)
        );
    }

    #[test]
    fn tokens_identity_and_sends_are_classified() {
        let got = |body: Value| Answer::Got {
            status: 200,
            retry_after: None,
            body,
        };
        assert_eq!(
            token_of(&got(json!({"errcode":0,"access_token":"AT1"}))),
            Ok("AT1".into())
        );
        assert_eq!(
            token_of(&got(json!({"errcode":40013}))),
            Err(Identity::Rejected)
        );
        let creds = creds();
        assert!(token_call(&creds).unwrap().path.contains("corpid=ww123"));
        assert!(token_call(&Creds::default().with(Role::CorpId, "a&b=c")).is_none());
        assert_eq!(
            identity_of(
                &got(json!({"errcode":0,"agentid":1000002,"name":"Acme"})),
                &creds
            ),
            Identity::Account {
                account: "ww123/1000002".into(),
                actor: Some("1000002".into()),
                display: Some("Acme".into()),
            }
        );
        // Another application's answer is not this account.
        assert_eq!(
            identity_of(&got(json!({"errcode":0,"agentid":1000009})), &creds),
            Identity::Rejected
        );
        assert_eq!(
            sent_of(&got(json!({"errcode":0,"msgid":"m1","invaliduser":""}))),
            Sent::Delivered("m1".into())
        );
        assert_eq!(
            sent_of(&got(json!({"errcode":0,"msgid":"m1","invaliduser":"u9"}))),
            Sent::Rejected(403, "recipient_unavailable")
        );
        assert_eq!(
            sent_of(&got(json!({"errcode":45009}))),
            Sent::RateLimited(60)
        );
        assert_eq!(
            sent_of(&got(json!({"errcode":-1}))),
            Sent::Unknown(Some(200))
        );
        assert_eq!(
            text_call(&creds, "AT", "zhangsan", "hi")
                .unwrap()
                .body
                .unwrap()["agentid"],
            1000002
        );
    }
}
