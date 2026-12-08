//! Corporate WeCom (企业微信, Cowork 21). **Not qualified**, and separate from personal WeChat:
//! connecting a WeCom app connects no WeChat account. Corporate identity mapping is Batch 7
//! (ADR-0248); here the account is the configured corp ID, confirmed by the token grant and the
//! agent read.
//!
//! Outbound: `gettoken` (corp ID + app secret), `agent/get` for the app's identity, and
//! `message/send` for text. A send is delivered only with `errcode = 0`, a `msgid` and no
//! rejected recipients.
//!
//! Inbound callbacks are always AES-256-CBC encrypted. This build verifies their
//! `msg_signature` (SHA-1 over the sorted token, timestamp, nonce and ciphertext) but has no
//! decryption, so every verified callback is refused as unsupported; the qualification record
//! says so.
use super::{
    Answer, Call, Creds, Identity, Refusal, Role, Sent, Verdict, clean, fresh, header_safe, opaque,
};
use serde_json::json;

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
    let agent = creds
        .get(Role::AgentId)
        .filter(|a| (1..=12).contains(&a.len()) && a.bytes().all(|b| b.is_ascii_digit()))?;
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
    match (body["errcode"].as_i64(), creds.get(Role::CorpId)) {
        (Some(0), Some(corp)) => Identity::Account {
            account: corp.to_owned(),
            actor: opaque(&body["agentid"]),
            display: body["name"].as_str().and_then(|s| clean(s, 160)),
        },
        (Some(40001 | 40014 | 42001 | 60011), _) => Identity::Rejected,
        _ => Identity::Unavailable,
    }
}

pub(in crate::resources::channels) fn text_call(
    creds: &Creds,
    token: &str,
    conversation: &str,
    text: &str,
) -> Option<Call> {
    let agent: i64 = creds.get(Role::AgentId)?.parse().ok()?;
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
    let refused = ["invaliduser", "invalidparty", "invalidtag"]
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

fn param<'a>(query: &'a str, name: &str) -> Option<&'a str> {
    query
        .split('&')
        .filter_map(|kv| kv.split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v)
        .filter(|v| !v.is_empty() && v.len() <= 256)
}

/// The ciphertext of a callback body (`<Encrypt><![CDATA[…]]></Encrypt>`).
fn ciphertext(raw: &[u8]) -> Option<&str> {
    let s = std::str::from_utf8(raw).ok()?;
    let start = s.find("<Encrypt><![CDATA[")? + "<Encrypt><![CDATA[".len();
    let len = s[start..].find("]]></Encrypt>")?;
    Some(&s[start..start + len])
}

pub(in crate::resources::channels) fn authenticate(
    query: Option<&str>,
    raw: &[u8],
    creds: &Creds,
    now: i64,
) -> Result<Verdict, Refusal> {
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
    let encrypted = ciphertext(raw).ok_or(Refusal::Unauthenticated)?;
    let expected = signature(token, ts, nonce, encrypted);
    if !fresh(at, now) || !super::same_secret(expected.as_bytes(), sig.as_bytes()) {
        return Err(Refusal::Unauthenticated);
    }
    Err(Refusal::Unsupported("payload_decryption_not_implemented"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn signature_sorts_before_hashing() {
        let a = signature("tok", "1", "n", "enc");
        assert_eq!(a, signature("enc", "n", "tok", "1"));
        assert_eq!(a.len(), 40);
        assert_ne!(a, signature("tok", "2", "n", "enc"));
    }

    #[test]
    fn verified_callbacks_are_refused_as_undecryptable() {
        let creds = Creds::default().with(Role::CallbackToken, "tok");
        let body = b"<xml><ToUserName><![CDATA[ww1]]></ToUserName><Encrypt><![CDATA[abc==]]></Encrypt></xml>";
        let sig = signature("tok", "1000", "n1", "abc==");
        let q = format!("msg_signature={sig}&timestamp=1000&nonce=n1");
        assert_eq!(
            authenticate(Some(&q), body, &creds, 1000),
            Err(Refusal::Unsupported("payload_decryption_not_implemented"))
        );
        let forged = "msg_signature=00&timestamp=1000&nonce=n1";
        assert_eq!(
            authenticate(Some(forged), body, &creds, 1000),
            Err(Refusal::Unauthenticated)
        );
        assert_eq!(
            authenticate(Some(&q), body, &creds, 2000),
            Err(Refusal::Unauthenticated)
        );
        assert_eq!(
            authenticate(None, body, &creds, 1000),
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
        let creds = Creds::default()
            .with(Role::CorpId, "ww123")
            .with(Role::AgentId, "1000002")
            .with(Role::CorpSecret, "s3cr3t");
        assert!(token_call(&creds).unwrap().path.contains("corpid=ww123"));
        assert!(token_call(&Creds::default().with(Role::CorpId, "a&b=c")).is_none());
        assert!(matches!(
            identity_of(&got(json!({"errcode":0,"agentid":1000002,"name":"Acme"})), &creds),
            Identity::Account { account, .. } if account == "ww123"
        ));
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
