//! Signed work identity shared by API dispatch and worker activities.
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::hmac;
use serde_json::Value;

pub fn sign(json: &str, key: &[u8]) -> String {
    let body = URL_SAFE_NO_PAD.encode(json);
    let mac = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, key), body.as_bytes());
    format!("{body}.{}", URL_SAFE_NO_PAD.encode(mac))
}

#[derive(Clone)]
pub struct WorkEnvelope {
    pub run_id: String,
    pub tenant_id: String,
    pub exp: f64,
}

fn uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

pub fn verify(token: &str, key: &[u8], now_millis: f64) -> Result<WorkEnvelope, &'static str> {
    let mut parts = token.split('.');
    let body = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or("malformed envelope")?;
    let tag = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or("malformed envelope")?;
    let signature = URL_SAFE_NO_PAD.decode(tag).map_err(|_| "bad signature")?;
    hmac::verify(
        &hmac::Key::new(hmac::HMAC_SHA256, key),
        body.as_bytes(),
        &signature,
    )
    .map_err(|_| "bad signature")?;
    let bytes = URL_SAFE_NO_PAD
        .decode(body)
        .map_err(|_| "malformed envelope")?;
    let parsed: Value = serde_json::from_slice(&bytes).map_err(|_| "malformed envelope")?;
    let field = |key: &str| {
        parsed
            .get(key)
            .and_then(Value::as_str)
            .filter(|s| uuid(s))
            .ok_or("invalid envelope fields")
    };
    let run_id = field("runId")?.to_owned();
    let tenant_id = field("tenantId")?.to_owned();
    let exp = parsed
        .get("exp")
        .and_then(Value::as_f64)
        .ok_or("invalid envelope fields")?;
    if exp * 1000.0 < now_millis {
        return Err("envelope expired");
    }
    Ok(WorkEnvelope {
        run_id,
        tenant_id,
        exp,
    })
}
