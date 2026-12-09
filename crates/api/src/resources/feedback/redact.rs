//! ADR-0239: server-side redaction of a support report before anyone reviews it.
//!
//! Diagnostics are an allowlist of five keys with strict formats: safe error codes, an HTTP
//! status, a build identifier, a reviewed timestamp and a route pattern without identifiers. A
//! value that looks like a credential, carries a record identifier or a private path, or does not
//! match its format is removed; only its key and the reason are kept (never the value). The
//! description keeps the person's words, with credential-like tokens and home-directory paths
//! replaced, and the number of replacements is reported.
use chrono::{DateTime, Duration, Utc};
use regex::Regex;
use std::sync::LazyLock;

/// Diagnostic keys a report may carry.
pub(super) const KEYS: [&str; 5] = [
    "error_code",
    "http_status",
    "build_id",
    "occurred_at",
    "route",
];

/// Most diagnostics one report carries.
pub(super) const MAX_DIAGNOSTICS: usize = 10;

pub(super) struct Redacted {
    pub kept: Vec<(String, String)>,
    pub removed: Vec<(String, &'static str)>,
}

static UUID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}")
        .expect("uuid pattern")
});
static ERROR_CODE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9_]{1,63}$").expect("error code pattern"));
static BUILD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$").expect("build pattern"));
static ROUTE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/t/\[tenantId\](/([a-z0-9-]{1,40}|\[[A-Za-z]{1,30}\])){0,12}$")
        .expect("route pattern")
});
static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\S+").expect("word pattern"));

/// Well-known credential prefixes (API keys, personal access tokens, bot tokens, JWTs).
const PREFIXES: [&str; 22] = [
    "sk-",
    "sk_live_",
    "sk_test_",
    "pk_live_",
    "rk_live_",
    "whsec_",
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "ghr_",
    "github_pat_",
    "glpat-",
    "xoxb-",
    "xoxp-",
    "xoxa-",
    "xapp-",
    "AKIA",
    "ASIA",
    "AIza",
    "ya29.",
    "eyJ",
];

/// Whether a single token looks like a credential: a known prefix, or a long mixed-case
/// alphanumeric run (a random key). UUIDs are identifiers, handled separately.
pub(super) fn credential_like(s: &str) -> bool {
    if PREFIXES
        .iter()
        .any(|p| s.starts_with(p) && s.len() > p.len() + 3)
    {
        return true;
    }
    if UUID.is_match(s) {
        return false;
    }
    let keyish = s
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"+/=_-.:".contains(&b));
    let (upper, lower, digit) = (
        s.bytes().any(|b| b.is_ascii_uppercase()),
        s.bytes().any(|b| b.is_ascii_lowercase()),
        s.bytes().any(|b| b.is_ascii_digit()),
    );
    let hex = s.bytes().all(|b| b.is_ascii_hexdigit());
    keyish
        && ((s.len() >= 24 && upper && lower && digit)
            || (s.len() >= 40 && digit && (upper || lower) && !hex)
            || (s.len() >= 48 && hex))
}

fn private_path(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    lower.contains("/users/")
        || lower.contains("/home/")
        || lower.starts_with("~/")
        || lower.contains(":\\users\\")
        || lower.starts_with("file:")
}

/// One diagnostic value as it would be sent, or why it is removed.
fn check(key: &str, value: &str, now: DateTime<Utc>) -> Result<String, &'static str> {
    let v = value.trim();
    if UUID.is_match(v) {
        return Err("identifier");
    }
    if credential_like(v) || v.split(['/', '=', '&', ' ']).any(credential_like) {
        return Err("credential_like");
    }
    if private_path(v) {
        return Err("private_path");
    }
    match key {
        "error_code" if ERROR_CODE.is_match(v) => Ok(v.to_owned()),
        "http_status"
            if v.len() == 3
                && matches!(v.as_bytes()[0], b'4' | b'5')
                && v.bytes().all(|b| b.is_ascii_digit()) =>
        {
            Ok(v.to_owned())
        }
        "build_id" if BUILD.is_match(v) => Ok(v.to_owned()),
        "occurred_at" => {
            if !v.ends_with('Z') {
                return Err("invalid_format");
            }
            let at = DateTime::parse_from_rfc3339(v)
                .map_err(|_| "invalid_format")?
                .with_timezone(&Utc);
            if at < now - Duration::days(30) || at > now + Duration::minutes(5) {
                return Err("stale_timestamp");
            }
            Ok(at.format("%Y-%m-%dT%H:%M:%SZ").to_string())
        }
        "route" if ROUTE.is_match(v) => Ok(v.to_owned()),
        _ => Err("invalid_format"),
    }
}

/// Redact the selected diagnostics. Keys outside the allowlist never reach here (input
/// validation refuses them); a repeated key keeps its first value.
pub(super) fn diagnostics(items: &[(String, String)], now: DateTime<Utc>) -> Redacted {
    let mut out = Redacted {
        kept: Vec::new(),
        removed: Vec::new(),
    };
    for (key, value) in items {
        if out.kept.iter().any(|(k, _)| k == key) || out.removed.iter().any(|(k, _)| k == key) {
            out.removed.push((key.clone(), "duplicate"));
            continue;
        }
        match check(key, value, now) {
            Ok(v) => out.kept.push((key.clone(), v)),
            Err(reason) => out.removed.push((key.clone(), reason)),
        }
    }
    out
}

const SECRET_KEYS: [&str; 12] = [
    "secret",
    "token",
    "password",
    "passwd",
    "pwd",
    "apikey",
    "api_key",
    "api-key",
    "cookie",
    "session",
    "credential",
    "authorization",
];
const HEADER_WORDS: [&str; 6] = [
    "authorization",
    "bearer",
    "cookie",
    "set-cookie",
    "x-api-key",
    "proxy-authorization",
];

/// The description with credential-like tokens and private paths replaced, and how many.
pub(super) fn description(text: &str) -> (String, u32) {
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    let mut count = 0u32;
    let mut after_header = false;
    for m in WORD.find_iter(text) {
        out.push_str(&text[last..m.start()]);
        last = m.end();
        let word = m.as_str();
        let core = word.trim_matches(|c: char| "\"'()[]{}<>,;".contains(c));
        let lower = core.to_ascii_lowercase();
        let header = HEADER_WORDS.contains(&lower.trim_end_matches(':'));
        let replaced = if after_header && !header && lower != "basic" {
            Some("[redacted]".to_owned())
        } else if let Some(i) = core.find(['=', ':']).filter(|&i| {
            i + 1 < core.len()
                && SECRET_KEYS
                    .iter()
                    .any(|s| core[..i].to_ascii_lowercase().contains(s))
        }) {
            Some(word.replacen(core, &format!("{}[redacted]", &core[..=i]), 1))
        } else if credential_like(core) {
            Some(word.replacen(core, "[redacted]", 1))
        } else if private_path(core) {
            Some(word.replacen(core, "[redacted path]", 1))
        } else {
            None
        };
        after_header = header;
        match replaced {
            Some(r) => {
                count += 1;
                out.push_str(&r);
            }
            None => out.push_str(word),
        }
    }
    out.push_str(&text[last..]);
    (out, count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-12-08T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc)
    }

    fn d(items: &[(&str, &str)]) -> Redacted {
        let v: Vec<(String, String)> = items
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        diagnostics(&v, now())
    }

    #[test]
    fn safe_diagnostics_are_kept() {
        let r = d(&[
            ("error_code", "feedback_review_stale"),
            ("http_status", "409"),
            ("build_id", "web-1.4.2+abc1234"),
            ("occurred_at", "2026-12-08T11:59:00.123Z"),
            ("route", "/t/[tenantId]/c/[companyId]/cowork"),
        ]);
        assert!(r.removed.is_empty(), "{:?}", r.removed);
        assert_eq!(r.kept.len(), 5);
        assert_eq!(r.kept[3].1, "2026-12-08T11:59:00Z");
    }

    #[test]
    fn secrets_identifiers_and_paths_are_removed_by_reason() {
        let r = d(&[
            (
                "error_code",
                concat!("sk_live_", "4eC39HqLyjWDarjtT1zdp7dc"),
            ),
            (
                "build_id",
                concat!("ghp_", "16C7e42F292c6912E7710c838347Ae178B4a"),
            ),
            ("route", "/t/7d0c1a8e-3b8f-4a43-9a3c-2b1f8a3e9d10/c/x"),
            ("http_status", "200"),
            ("occurred_at", "2026-10-01T00:00:00Z"),
        ]);
        assert!(r.kept.is_empty());
        let reasons: Vec<_> = r.removed.iter().map(|(_, why)| *why).collect();
        assert_eq!(
            reasons,
            [
                "credential_like",
                "credential_like",
                "identifier",
                "invalid_format",
                "stale_timestamp"
            ]
        );
        let p = d(&[("route", "/Users/ann/secret.txt")]);
        assert_eq!(p.removed[0].1, "private_path");
    }

    #[test]
    fn repeated_keys_keep_the_first() {
        let r = d(&[("error_code", "not_found"), ("error_code", "conflict")]);
        assert_eq!(r.kept, vec![("error_code".into(), "not_found".into())]);
        assert_eq!(r.removed, vec![("error_code".into(), "duplicate")]);
    }

    #[test]
    fn credential_detection() {
        assert!(credential_like("sk-proj-abcdefghijklmnop"));
        assert!(credential_like("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig"));
        assert!(credential_like("AbCdEfGh1234567890IjKlMnOp"));
        assert!(!credential_like("feedback_review_stale"));
        assert!(!credential_like("7d0c1a8e-3b8f-4a43-9a3c-2b1f8a3e9d10"));
        assert!(!credential_like("0123456789abcdef0123456789abcdef01234567"));
        assert!(!credential_like("Hello"));
    }

    #[test]
    fn description_keeps_words_and_replaces_secrets() {
        let (text, n) = description(
            "Saving failed.\nAuthorization: Bearer abc.def.ghi and password=hunter2, key sk-live-1234567890abcdef in /Users/ann/notes.txt",
        );
        assert_eq!(n, 4, "{text}");
        assert!(!text.contains("abc.def.ghi"));
        assert!(!text.contains("hunter2"));
        assert!(!text.contains("sk-live"));
        assert!(!text.contains("/Users/ann"));
        assert!(text.starts_with("Saving failed.\nAuthorization: Bearer [redacted] and password=[redacted], key [redacted] in [redacted path]"));
        assert_eq!(description("Nothing secret here.").1, 0);
    }
}
