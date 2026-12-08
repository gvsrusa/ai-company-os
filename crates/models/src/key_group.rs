//! Ordered provider key groups: discovery parsing, outcome classification and reference selection
//! (ADR-0225 addendum, Cowork 08b).
//!
//! A key group is an ordered list of credential references for one configured endpoint. A call
//! tries the first eligible reference; it advances to the next one only when the provider gave a
//! *definitive rejection known to precede billable execution* (a refused credential, a model the
//! key is not entitled to, or a rate limit), or when nothing was transmitted at all. Any outcome
//! that may have been processed (a 5xx, a timeout or a transport failure after the request left)
//! is ambiguous: the attempt keeps its reservation and no second billable call is made. The
//! destination, named model and retention terms never change while advancing.
use serde_json::Value;

/// The most references one group may hold.
pub const MAX_MEMBERS: usize = 8;
/// At most this many probes of one reviewed batch are in flight at once.
pub const MAX_CONCURRENCY: usize = 2;
/// The longest rate-limit backoff honoured from a provider's `Retry-After`, in seconds.
pub const MAX_BACKOFF_SECS: u64 = 3600;
/// The backoff applied to a 429 without a usable `Retry-After`, in seconds.
pub const DEFAULT_BACKOFF_SECS: u64 = 60;
/// The most model identifiers kept from one discovery answer, and the longest identifier.
pub const MAX_MODELS: usize = 500;
pub const MAX_MODEL_ID: usize = 200;

/// What one attempt with one reference established.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Disposition {
    /// The provider answered the operation.
    Ok,
    /// The provider refused the credential (401/403) before doing any work.
    InvalidCredential,
    /// The key is not entitled to the named model, or the model is not served (404).
    NotEntitled,
    /// The provider rate-limited the key (429); it is skipped until its backoff ends.
    RateLimited,
    /// The provider answered, but not with a usable result (4xx other than the above, or a body
    /// that does not prove the operation). Not a key problem: the call stops.
    Failed,
    /// Nothing reached the provider (no connection could be made).
    Unreachable,
    /// The request may have been processed but no definitive answer arrived (5xx, deadline,
    /// transport failure after sending, oversized answer). Its charge awaits reconciliation.
    Ambiguous,
    /// Discovery is not offered by this destination (404/405 on the listing path), or the listing
    /// is not in a known format.
    Unsupported,
    /// Not attempted: disabled, in backoff, removed from the group, or the batch stopped first.
    Skipped,
    /// Refused before sending (the reference could not be resolved or used).
    Refused,
}

impl Disposition {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::InvalidCredential => "invalidCredential",
            Self::NotEntitled => "notEntitled",
            Self::RateLimited => "rateLimited",
            Self::Failed => "failed",
            Self::Unreachable => "unreachable",
            Self::Ambiguous => "ambiguous",
            Self::Unsupported => "unsupported",
            Self::Skipped => "skipped",
            Self::Refused => "refused",
        }
    }
    /// Whether a rotating call may try the next reference after this outcome: only a definitive
    /// rejection that precedes billable execution, or an attempt that transmitted nothing.
    pub fn advances(self) -> bool {
        matches!(
            self,
            Self::InvalidCredential
                | Self::NotEntitled
                | Self::RateLimited
                | Self::Unreachable
                | Self::Skipped
                | Self::Refused
        )
    }
}

/// How a non-success HTTP status of a model call is classified, with its stable code.
pub fn classify_call_status(status: u16) -> (Disposition, &'static str) {
    match status {
        401 | 403 => (Disposition::InvalidCredential, "credential_refused"),
        404 => (Disposition::NotEntitled, "model_not_entitled"),
        429 => (Disposition::RateLimited, "rate_limited"),
        300..=399 => (Disposition::Failed, "redirected"),
        400..=499 => (Disposition::Failed, "http_status"),
        _ => (Disposition::Ambiguous, "provider_error"),
    }
}

/// How a non-success HTTP status of a discovery listing is classified. Listing models is not a
/// billable model call, so nothing here is ambiguous about charge.
pub fn classify_discovery_status(status: u16) -> (Disposition, &'static str) {
    match status {
        401 | 403 => (Disposition::InvalidCredential, "credential_refused"),
        404 | 405 | 501 => (Disposition::Unsupported, "discovery_unsupported"),
        429 => (Disposition::RateLimited, "rate_limited"),
        300..=399 => (Disposition::Failed, "redirected"),
        _ => (Disposition::Failed, "http_status"),
    }
}

/// The backoff a 429 asks for, in whole seconds within `1..=MAX_BACKOFF_SECS`. `Retry-After`
/// may be delta-seconds; an HTTP date or anything unusable falls back to the default.
pub fn backoff_secs(retry_after: Option<&str>) -> u64 {
    retry_after
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map_or(DEFAULT_BACKOFF_SECS, |s| s.clamp(1, MAX_BACKOFF_SECS))
}

/// One member of a group as selection sees it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Member {
    pub position: u8,
    pub enabled: bool,
    /// Unix seconds until which the reference is rate-limited, from its latest attempt.
    pub backoff_until: Option<i64>,
}

/// Why a member is not tried now, if it is not.
pub fn excluded(m: &Member, now: i64) -> Option<&'static str> {
    if !m.enabled {
        return Some("disabled");
    }
    if m.backoff_until.is_some_and(|t| t > now) {
        return Some("rate_limit_backoff");
    }
    None
}

/// The positions a rotating call tries, in the group's order: enabled members not in backoff.
pub fn order(members: &[Member], now: i64) -> Vec<u8> {
    let mut sorted: Vec<&Member> = members.iter().collect();
    sorted.sort_by_key(|m| m.position);
    sorted
        .into_iter()
        .filter(|m| excluded(m, now).is_none())
        .map(|m| m.position)
        .collect()
}

/// The listing URL of a family's model discovery, from the endpoint's base URL.
pub fn discovery_url(base_url: &str) -> String {
    format!("{}/models", base_url.trim_end_matches('/'))
}

fn model_id_ok(s: &str) -> bool {
    (1..=MAX_MODEL_ID).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:/-@+".contains(&b))
}

/// The model identifiers of an OpenAI-compatible `GET /models` answer (`{"data":[{"id":…}]}`),
/// de-duplicated and sorted. Identifiers outside a conservative character set are dropped, so a
/// listing can never inject text into a route. `Err` when the body is not a listing at all.
pub fn parse_models(body: &str) -> Result<(Vec<String>, bool), &'static str> {
    let v: Value = serde_json::from_str(body).map_err(|_| "malformed")?;
    let items = v
        .get("data")
        .and_then(Value::as_array)
        .ok_or("not_a_listing")?;
    let mut ids: Vec<String> = items
        .iter()
        .filter_map(|i| i.get("id").and_then(Value::as_str))
        .filter(|s| model_id_ok(s))
        .map(str::to_owned)
        .collect();
    ids.sort_unstable();
    ids.dedup();
    let truncated = ids.len() > MAX_MODELS;
    ids.truncate(MAX_MODELS);
    Ok((ids, truncated))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_pre_billing_rejections_advance() {
        assert_eq!(
            classify_call_status(401),
            (Disposition::InvalidCredential, "credential_refused")
        );
        assert_eq!(classify_call_status(403).0, Disposition::InvalidCredential);
        assert_eq!(classify_call_status(404).0, Disposition::NotEntitled);
        assert_eq!(classify_call_status(429).0, Disposition::RateLimited);
        assert_eq!(classify_call_status(400).0, Disposition::Failed);
        assert_eq!(classify_call_status(302).0, Disposition::Failed);
        assert_eq!(classify_call_status(500).0, Disposition::Ambiguous);
        assert_eq!(classify_call_status(503).0, Disposition::Ambiguous);
        for d in [
            Disposition::InvalidCredential,
            Disposition::NotEntitled,
            Disposition::RateLimited,
            Disposition::Unreachable,
            Disposition::Skipped,
            Disposition::Refused,
        ] {
            assert!(d.advances(), "{d:?}");
        }
        for d in [
            Disposition::Ok,
            Disposition::Failed,
            Disposition::Ambiguous,
            Disposition::Unsupported,
        ] {
            assert!(!d.advances(), "{d:?}");
        }
    }

    #[test]
    fn discovery_statuses() {
        assert_eq!(classify_discovery_status(404).0, Disposition::Unsupported);
        assert_eq!(classify_discovery_status(405).0, Disposition::Unsupported);
        assert_eq!(
            classify_discovery_status(401).0,
            Disposition::InvalidCredential
        );
        assert_eq!(classify_discovery_status(429).0, Disposition::RateLimited);
        assert_eq!(classify_discovery_status(500).0, Disposition::Failed);
    }

    #[test]
    fn backoff_is_bounded() {
        assert_eq!(backoff_secs(Some("7")), 7);
        assert_eq!(backoff_secs(Some(" 0 ")), 1);
        assert_eq!(backoff_secs(Some("999999")), MAX_BACKOFF_SECS);
        assert_eq!(
            backoff_secs(Some("Wed, 21 Oct 2015 07:28:00 GMT")),
            DEFAULT_BACKOFF_SECS
        );
        assert_eq!(backoff_secs(None), DEFAULT_BACKOFF_SECS);
    }

    #[test]
    fn selection_keeps_order_and_skips_disabled_and_backoff() {
        let m = |position, enabled, backoff_until| Member {
            position,
            enabled,
            backoff_until,
        };
        let members = [
            m(3, true, None),
            m(1, true, Some(200)),
            m(2, false, None),
            m(4, true, Some(50)),
        ];
        assert_eq!(order(&members, 100), vec![3, 4]);
        assert_eq!(order(&members, 300), vec![1, 3, 4]);
        assert_eq!(excluded(&members[2], 0), Some("disabled"));
        assert_eq!(excluded(&members[1], 100), Some("rate_limit_backoff"));
        assert!(order(&[], 0).is_empty());
    }

    #[test]
    fn listings_parse_safely() {
        let (ids, cut) = parse_models(
            r#"{"object":"list","data":[{"id":"gpt-b"},{"id":"gpt-a"},{"id":"gpt-a"},{"id":"bad id"},{"id":"x\u0000"},{"nope":1}]}"#,
        )
        .unwrap();
        assert_eq!(ids, vec!["gpt-a", "gpt-b"]);
        assert!(!cut);
        assert_eq!(parse_models("not json"), Err("malformed"));
        assert_eq!(parse_models(r#"{"models":[]}"#), Err("not_a_listing"));
        let many: Vec<String> = (0..600).map(|i| format!(r#"{{"id":"m{i:04}"}}"#)).collect();
        let (ids, cut) = parse_models(&format!(r#"{{"data":[{}]}}"#, many.join(","))).unwrap();
        assert_eq!(ids.len(), MAX_MODELS);
        assert!(cut);
        assert_eq!(
            discovery_url("https://api.example.com/v1/"),
            "https://api.example.com/v1/models"
        );
    }
}
