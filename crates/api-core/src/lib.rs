pub mod design_tokens;
pub mod envelope;
pub mod metrics;
pub mod png;
pub mod search;
pub mod summary;
pub mod work_queue;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::hmac;
use std::collections::HashMap;

/// Wire-compatible with existing scope-bound Node pagination tokens.
pub struct CursorCodec(hmac::Key);

impl CursorCodec {
    pub fn new(key: &[u8]) -> Self {
        Self(hmac::Key::new(hmac::HMAC_SHA256, key))
    }

    pub fn seal(&self, scope: &str, json: &str) -> String {
        let payload = URL_SAFE_NO_PAD.encode(json);
        let tag = hmac::sign(&self.0, format!("{scope}\n{payload}").as_bytes());
        format!("{payload}.{}", URL_SAFE_NO_PAD.encode(tag))
    }

    pub fn open(&self, scope: &str, token: &str) -> Option<String> {
        let (payload, tag) = token.split_once('.')?;
        if payload.is_empty() {
            return None;
        }
        let signature = URL_SAFE_NO_PAD.decode(tag).ok()?;
        hmac::verify(
            &self.0,
            format!("{scope}\n{payload}").as_bytes(),
            &signature,
        )
        .ok()?;
        String::from_utf8(URL_SAFE_NO_PAD.decode(payload).ok()?).ok()
    }
}

/// Fixed windows are process-local. Each API instance owns its own limiters.
pub struct RateLimiter {
    limit: u32,
    window_ms: i64,
    windows: HashMap<String, Window>,
}
struct Window {
    count: u32,
    reset_at: i64,
}
impl RateLimiter {
    pub fn new(limit: u32, window_ms: i64) -> Self {
        Self {
            limit,
            window_ms,
            windows: HashMap::new(),
        }
    }

    pub fn consume(&mut self, key: &str, now: i64) -> bool {
        if let Some(window) = self.windows.get_mut(key)
            && window.reset_at > now
        {
            if window.count >= self.limit {
                return false;
            }
            window.count += 1;
            return true;
        }
        if self.windows.len() > 10_000 {
            self.windows.retain(|_, w| w.reset_at > now);
        }
        self.windows.insert(
            key.to_owned(),
            Window {
                count: 1,
                reset_at: now.saturating_add(self.window_ms),
            },
        );
        true
    }
}
