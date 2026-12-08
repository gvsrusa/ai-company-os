//! ADR-0239: the `support-intake-v1` adapter. **Not yet qualified.** No operator-owned support
//! intake has passed qualification, so this adapter reaches only a loopback stand-in, and only
//! where loopback integration targets are allowed (development and test). Any other intake URL
//! is stored but unavailable: drafts stay drafts and nothing leaves.
//!
//! Protocol: `POST {intake}/reports` with the exact reviewed bytes, `Authorization: Bearer
//! <token>`, `Idempotency-Key: <attempt id>` and `X-Payload-Digest`. The intake answers with a
//! signed acceptance `{acceptanceId, idempotencyKey, payloadDigest, signature}`, where `signature`
//! is hex HMAC-SHA256 under the destination's acceptance key over
//! `support-intake-v1\n<acceptanceId>\n<idempotencyKey>\n<payloadDigest>`. Only a valid signature
//! for this key and digest is an acceptance; a bare success is not. `GET {intake}/reports/<key>`
//! returns the same acceptance for a key it holds and 404 for one it never received.
use crate::App;
use serde_json::Value;
use std::time::Duration;

pub(super) const PROTOCOL: &str = "support-intake-v1";
/// How long one intake call may take before its outcome is unknown.
const TIMEOUT: Duration = Duration::from_secs(8);

pub(super) struct Adapter {
    base: url::Url,
    client: reqwest::Client,
}

/// The adapter for this destination, or none while it is not qualified for it.
pub(super) fn adapter(app: &App, intake_url: &str) -> Option<Adapter> {
    let base = url::Url::parse(intake_url).ok()?;
    if !app.loopback_integrations || !stand_in(&base) {
        return None;
    }
    Some(Adapter {
        base,
        client: app.provider_http.clone()?,
    })
}

/// A local stand-in: plain loopback host, no credentials, query or fragment.
pub(super) fn stand_in(u: &url::Url) -> bool {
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

#[cfg_attr(test, derive(Debug, PartialEq))]
pub(super) enum Sent {
    /// Authenticated acceptance: the intake's acceptance ID.
    Accepted(String),
    /// The intake refused it (HTTP status): nothing was accepted.
    Rejected(u16),
    /// No connection was made: nothing can have arrived.
    Unreached,
    /// It may or may not have arrived (timeout, broken or unsigned reply, server error).
    Unknown(Option<u16>),
}

#[cfg_attr(test, derive(Debug, PartialEq))]
pub(super) enum Lookup {
    Accepted(String),
    /// The intake holds nothing under this key.
    NotReceived,
    Unknown(Option<u16>),
}

pub(super) struct Credentials<'a> {
    pub token: &'a str,
    pub acceptance_key: &'a [u8],
}

impl Adapter {
    fn endpoint(&self, tail: &str) -> Option<url::Url> {
        let base = self.base.as_str().trim_end_matches('/');
        url::Url::parse(&format!("{base}/reports{tail}")).ok()
    }

    /// Send the exact payload bytes under the attempt's key.
    pub(super) async fn send(
        &self,
        c: &Credentials<'_>,
        key: &str,
        digest: &str,
        payload: Vec<u8>,
    ) -> Sent {
        let Some(url) = self.endpoint("") else {
            return Sent::Unreached;
        };
        let request = self
            .client
            .post(url)
            .timeout(TIMEOUT)
            .bearer_auth(c.token)
            .header("Idempotency-Key", key)
            .header("X-Payload-Digest", digest)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(payload);
        match request.send().await {
            Err(e) if e.is_connect() => Sent::Unreached,
            Err(_) => Sent::Unknown(None),
            Ok(res) => {
                let status = res.status().as_u16();
                let body = res
                    .bytes()
                    .await
                    .ok()
                    .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
                sent_of(status, body.as_ref(), c.acceptance_key, key, digest)
            }
        }
    }

    /// What the intake holds under this key.
    pub(super) async fn lookup(&self, c: &Credentials<'_>, key: &str, digest: &str) -> Lookup {
        let Some(url) = self.endpoint(&format!("/{key}")) else {
            return Lookup::Unknown(None);
        };
        match self
            .client
            .get(url)
            .timeout(TIMEOUT)
            .bearer_auth(c.token)
            .send()
            .await
        {
            Err(_) => Lookup::Unknown(None),
            Ok(res) => {
                let status = res.status().as_u16();
                if status == 404 {
                    return Lookup::NotReceived;
                }
                let body = res
                    .bytes()
                    .await
                    .ok()
                    .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
                match (
                    status,
                    body.and_then(|b| accepted(&b, c.acceptance_key, key, digest)),
                ) {
                    (200, Some(id)) => Lookup::Accepted(id),
                    _ => Lookup::Unknown(Some(status)),
                }
            }
        }
    }
}

fn sent_of(status: u16, body: Option<&Value>, secret: &[u8], key: &str, digest: &str) -> Sent {
    match status {
        200 | 201 => match body.and_then(|b| accepted(b, secret, key, digest)) {
            Some(id) => Sent::Accepted(id),
            // A success without an authenticated acceptance confirms nothing.
            None => Sent::Unknown(Some(status)),
        },
        408 => Sent::Unknown(Some(status)),
        400..=499 => Sent::Rejected(status),
        _ => Sent::Unknown(Some(status)),
    }
}

/// The text an acceptance signature covers.
pub(super) fn signed_text(acceptance: &str, key: &str, digest: &str) -> String {
    format!("{PROTOCOL}\n{acceptance}\n{key}\n{digest}")
}

/// The acceptance ID, when the body is a valid signed acceptance of this key and digest.
fn accepted(body: &Value, secret: &[u8], key: &str, digest: &str) -> Option<String> {
    let id = body["acceptanceId"].as_str()?;
    let valid_id = (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b));
    if !valid_id
        || body["idempotencyKey"].as_str()? != key
        || body["payloadDigest"].as_str()? != digest
    {
        return None;
    }
    let signature = hex::decode(body["signature"].as_str()?).ok()?;
    let k = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret);
    ring::hmac::verify(&k, signed_text(id, key, digest).as_bytes(), &signature).ok()?;
    Some(id.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const KEY: &str = "0f9a3d4e-1b2c-4d5e-8f90-123456789abc";
    const DIGEST: &str = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn sign(secret: &[u8], id: &str, key: &str, digest: &str) -> String {
        let k = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret);
        hex::encode(ring::hmac::sign(&k, signed_text(id, key, digest).as_bytes()).as_ref())
    }

    fn body(secret: &[u8], id: &str) -> Value {
        json!({"acceptanceId": id, "idempotencyKey": KEY, "payloadDigest": DIGEST,
               "signature": sign(secret, id, KEY, DIGEST)})
    }

    #[test]
    fn only_loopback_stand_ins_are_reachable() {
        let ok = |s: &str| stand_in(&url::Url::parse(s).unwrap());
        assert!(ok("http://127.0.0.1:4545/intake"));
        assert!(ok("http://localhost:9/"));
        assert!(!ok("https://support.example.com/intake"));
        assert!(!ok("http://10.0.0.1"));
        assert!(!ok("http://user:pw@127.0.0.1"));
        assert!(!ok("http://127.0.0.1/?x=1"));
    }

    #[test]
    fn only_a_signed_acceptance_of_this_key_and_digest_is_delivered() {
        let secret = b"acceptance-secret";
        assert_eq!(
            sent_of(201, Some(&body(secret, "sr_1")), secret, KEY, DIGEST),
            Sent::Accepted("sr_1".into())
        );
        // A bare success, a wrong signature, another key or another digest confirm nothing.
        assert_eq!(
            sent_of(200, Some(&json!({"ok": true})), secret, KEY, DIGEST),
            Sent::Unknown(Some(200))
        );
        assert_eq!(
            sent_of(200, Some(&body(b"other", "sr_1")), secret, KEY, DIGEST),
            Sent::Unknown(Some(200))
        );
        let mut wrong = body(secret, "sr_1");
        wrong["idempotencyKey"] = json!("another");
        assert_eq!(
            sent_of(200, Some(&wrong), secret, KEY, DIGEST),
            Sent::Unknown(Some(200))
        );
        assert_eq!(
            sent_of(200, Some(&body(secret, "sr_1")), secret, KEY, "sha256:bb"),
            Sent::Unknown(Some(200))
        );
        assert_eq!(
            sent_of(200, None, secret, KEY, DIGEST),
            Sent::Unknown(Some(200))
        );
    }

    #[test]
    fn refusals_and_ambiguous_answers() {
        let s = b"k";
        assert_eq!(sent_of(400, None, s, KEY, DIGEST), Sent::Rejected(400));
        assert_eq!(sent_of(401, None, s, KEY, DIGEST), Sent::Rejected(401));
        assert_eq!(sent_of(429, None, s, KEY, DIGEST), Sent::Rejected(429));
        assert_eq!(sent_of(408, None, s, KEY, DIGEST), Sent::Unknown(Some(408)));
        assert_eq!(sent_of(500, None, s, KEY, DIGEST), Sent::Unknown(Some(500)));
        assert_eq!(sent_of(302, None, s, KEY, DIGEST), Sent::Unknown(Some(302)));
    }

    #[test]
    fn acceptance_ids_are_bounded() {
        let secret = b"k";
        let long = "x".repeat(129);
        assert_eq!(accepted(&body(secret, &long), secret, KEY, DIGEST), None);
        assert_eq!(accepted(&body(secret, "a b"), secret, KEY, DIGEST), None);
    }
}
