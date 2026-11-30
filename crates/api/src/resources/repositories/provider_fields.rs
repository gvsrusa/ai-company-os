use chrono::{DateTime, NaiveDate, SecondsFormat};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

pub(super) static LOGIN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9-]{1,39}(\[bot\])?$").unwrap());
pub(super) fn clipped(v: &Value, limit: usize) -> Option<String> {
    v.as_str()
        .map(|s| String::from_utf16_lossy(&s.encode_utf16().take(limit).collect::<Vec<_>>()))
}
pub(super) fn integer(v: &Value) -> Option<i64> {
    v.as_f64()
        .filter(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
        .map(|n| n as i64)
}
pub(in crate::resources) fn reported_at(v: &Value) -> Option<String> {
    let s = v.as_str().filter(|s| s.encode_utf16().count() <= 40)?;
    let at = DateTime::parse_from_rfc3339(s)
        .or_else(|_| DateTime::parse_from_rfc2822(s))
        .ok()
        .map(|d| d.to_utc())
        .or_else(|| {
            NaiveDate::parse_from_str(s, "%Y-%m-%d")
                .ok()?
                .and_hms_opt(0, 0, 0)
                .map(|date| date.and_utc())
        })?;
    Some(at.to_rfc3339_opts(SecondsFormat::Millis, true))
}
