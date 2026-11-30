//! The subscription timestamp and raw request bytes are authenticated together.
use ring::hmac;
use subtle::ConstantTimeEq;

fn mac(body: &[u8], timestamp: &str, key: &[u8]) -> hmac::Tag {
    let mut ctx = hmac::Context::with_key(&hmac::Key::new(hmac::HMAC_SHA256, key));
    ctx.update(timestamp.as_bytes());
    ctx.update(b".");
    ctx.update(body);
    ctx.sign()
}

pub fn sign(body: &[u8], timestamp: f64, key: &[u8]) -> String {
    let mut fmt = ryu_js::Buffer::new();
    format!(
        "sha256={}",
        hex::encode(mac(body, fmt.format(timestamp), key))
    )
}

pub fn verify(
    body: &[u8],
    signature: &str,
    timestamp: &str,
    key: &[u8],
    now: f64,
    tolerance: f64,
) -> bool {
    let Some(digest) = signature.strip_prefix("sha256=") else {
        return false;
    };
    if digest.len() != 64
        || !digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || !(1..=12).contains(&timestamp.len())
        || !timestamp.bytes().all(|b| b.is_ascii_digit())
    {
        return false;
    }
    let Ok(seconds) = timestamp.parse::<u64>() else {
        return false;
    };
    if (now - seconds as f64).abs() > tolerance {
        return false;
    }
    let mut given = [0u8; 32];
    hex::decode_to_slice(digest, &mut given).is_ok()
        && bool::from(mac(body, &seconds.to_string(), key).as_ref().ct_eq(&given))
}
