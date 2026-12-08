//! Cowork slice 13 (ADR-0227): a read-only web search adapter over an approved `http` connection.
//!
//! The adapter builds one bounded `GET {baseUrl}/search?q=…&count=…&format=json` inside the
//! connection's path scope and parses a JSON list of results. It understands two response shapes:
//! the SearXNG JSON format (`results[].{title,url,content}`) and the Brave Web Search shape
//! (`web.results[].{title,url,description}`). Neither real provider is qualified by this code: a
//! provider is qualified only by a recorded real retrieval against it (see ADR-0227).
//!
//! The transport never follows redirects: a 3xx answer is reported as `redirect_denied`, so a
//! redirect cannot carry the request to a destination the connection's policy did not admit.
use crate::rest::{self, Call, Reply, ScopeError};
use aicos_outbound::Failure;
use serde_json::Value;
use url::Url;

/// Identifies this adapter (and its response parsing) in every retrieval receipt.
pub const ADAPTER: &str = "search-json-v1";
/// The path the adapter requests below the connection's base URL.
pub const PATH: &str = "/search";
pub const QUERY_MAX_CHARS: usize = 400;
pub const RESULTS_MAX: u32 = 10;
pub const RESULTS_DEFAULT: u32 = 5;
/// The response bytes a search may return (the guarded transport's cap).
pub const BYTES_MAX: usize = rest::RESPONSE_CAP;
/// How long one search may take, end to end.
pub const TIMEOUT_MS: u64 = rest::TIMEOUT_MS;
const TITLE_MAX: usize = 300;
const SNIPPET_MAX: usize = 1_000;
const URL_MAX: usize = 2_000;

/// The explicit outcome of one bounded search. `Ok` and `ZeroResults` are retrievals; every other
/// outcome returned no result to the run.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Ok,
    ZeroResults,
    InvalidRequest,
    ConnectorNotGranted,
    ConnectorInactive,
    DestinationDenied,
    RedirectDenied,
    Timeout,
    ByteLimit,
    MalformedResponse,
    CredentialUnavailable,
    CredentialRejected,
    ProviderError,
    Stopped,
    Unavailable,
}
impl Outcome {
    pub fn code(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::ZeroResults => "zero_results",
            Self::InvalidRequest => "invalid_request",
            Self::ConnectorNotGranted => "connector_not_granted",
            Self::ConnectorInactive => "connector_inactive",
            Self::DestinationDenied => "destination_denied",
            Self::RedirectDenied => "redirect_denied",
            Self::Timeout => "timeout",
            Self::ByteLimit => "byte_limit",
            Self::MalformedResponse => "malformed_response",
            Self::CredentialUnavailable => "credential_unavailable",
            Self::CredentialRejected => "credential_rejected",
            Self::ProviderError => "provider_error",
            Self::Stopped => "stopped",
            Self::Unavailable => "unavailable",
        }
    }
    /// Whether a request may have reached the provider. A denial before sending made none.
    pub fn requested(self) -> bool {
        !matches!(
            self,
            Self::InvalidRequest
                | Self::ConnectorNotGranted
                | Self::ConnectorInactive
                | Self::DestinationDenied
                | Self::CredentialUnavailable
                | Self::Stopped
        )
    }
}

/// One search result as the provider described it. Title and snippet are untrusted text.
#[derive(Debug, PartialEq)]
pub struct Hit {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

#[derive(Debug)]
pub struct Parsed {
    pub hits: Vec<Hit>,
    /// Results the provider returned past the requested count, or with an unusable URL.
    pub dropped: usize,
}

fn clip(s: &str, n: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(n).collect::<Vec<_>>())
}

/// A trimmed query of 1–400 characters without control characters.
pub fn query(raw: &str) -> Result<String, &'static str> {
    let q = raw.trim();
    if q.is_empty() {
        return Err("query must not be empty");
    }
    if q.chars().count() > QUERY_MAX_CHARS {
        return Err("query must be at most 400 characters");
    }
    if q.chars().any(char::is_control) {
        return Err("query must not contain control characters");
    }
    Ok(q.to_owned())
}

/// The requested result count: 1–10, five when absent.
pub fn count(raw: &Value) -> Result<u32, &'static str> {
    match raw {
        Value::Null => Ok(RESULTS_DEFAULT),
        v => v
            .as_u64()
            .filter(|n| (1..=u64::from(RESULTS_MAX)).contains(n))
            .map(|n| n as u32)
            .ok_or("maxResults must be a whole number from 1 to 10"),
    }
}

/// The scoped request: the connection's path scope must admit `/search`, or nothing is sent.
pub fn prepare(base: &str, allowed: &[String], q: &str, n: u32) -> Result<Call, ScopeError> {
    let pairs = [
        ("q".to_owned(), q.to_owned()),
        ("count".to_owned(), n.to_string()),
        ("format".to_owned(), "json".to_owned()),
    ];
    Call::prepare(base, allowed, "GET", PATH, &pairs)
}

/// The URL recorded for a request: origin and path only. The query (the search text) is
/// recorded separately; credentials never appear in a connection URL.
pub fn safe_destination(url: &str) -> String {
    Url::parse(url).map_or_else(
        |_| "unknown".into(),
        |u| format!("{}{}", u.origin().ascii_serialization(), u.path()),
    )
}

/// Maps a transport failure. A refusal happens before any byte is sent.
pub fn network(failure: &Failure) -> Outcome {
    match failure {
        Failure::Refused(_) => Outcome::DestinationDenied,
        Failure::TooLarge(_) => Outcome::ByteLimit,
        Failure::Unavailable(m) if m.starts_with("no response within") => Outcome::Timeout,
        Failure::Unavailable(_) => Outcome::Unavailable,
    }
}

/// A result URL the run may cite: an absolute http(s) URL without credentials, fragment removed.
fn citable(raw: &str) -> Option<String> {
    if raw.len() > URL_MAX {
        return None;
    }
    let mut url = Url::parse(raw).ok()?;
    if !aicos_outbound::fetch_url_allowed(&url) || url.host_str().is_none_or(str::is_empty) {
        return None;
    }
    url.set_fragment(None);
    Some(url.to_string())
}

/// Plain text from a provider string: tags removed, entities for markup characters decoded,
/// whitespace collapsed. The result is still untrusted and is only ever rendered as text.
fn text(raw: &str, n: usize) -> String {
    let mut out = String::with_capacity(raw.len().min(n * 2));
    let mut tag = false;
    for c in raw.chars() {
        match c {
            '<' => tag = true,
            '>' if tag => tag = false,
            _ if !tag => out.push(if c.is_control() { ' ' } else { c }),
            _ => {}
        }
    }
    let out = out
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&");
    clip(&out.split_whitespace().collect::<Vec<_>>().join(" "), n)
}

/// Classifies a reply and extracts at most `n` citable results.
pub fn parse(reply: &Reply, n: u32) -> Result<Parsed, Outcome> {
    match reply.status {
        300..=399 => return Err(Outcome::RedirectDenied),
        401 | 403 => return Err(Outcome::CredentialRejected),
        200..=299 => {}
        _ => return Err(Outcome::ProviderError),
    }
    if reply.truncated {
        return Err(Outcome::ByteLimit);
    }
    let body: Value = serde_json::from_str(&reply.body).map_err(|_| Outcome::MalformedResponse)?;
    let list = body["results"]
        .as_array()
        .or_else(|| body["web"]["results"].as_array())
        .ok_or(Outcome::MalformedResponse)?;
    let mut hits = Vec::new();
    let mut dropped = 0;
    for item in list {
        let url = item["url"].as_str().and_then(citable);
        let title = item["title"].as_str().map(|t| text(t, TITLE_MAX));
        let (Some(url), Some(title)) = (url, title) else {
            dropped += 1;
            continue;
        };
        if hits.len() == n as usize {
            dropped += 1;
            continue;
        }
        let snippet = ["content", "description", "snippet"]
            .iter()
            .find_map(|k| item[*k].as_str())
            .map(|s| text(s, SNIPPET_MAX))
            .unwrap_or_default();
        hits.push(Hit {
            title: if title.is_empty() { url.clone() } else { title },
            url,
            snippet,
        });
    }
    Ok(Parsed { hits, dropped })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn reply(status: u16, body: &str) -> Reply {
        Reply {
            status,
            content_type: Some("application/json".into()),
            body: body.into(),
            sha256: String::new(),
            truncated: false,
        }
    }

    #[test]
    fn bounds_the_query_and_count() {
        assert_eq!(query("  rust  ").unwrap(), "rust");
        assert!(query("   ").is_err());
        assert!(query(&"a".repeat(401)).is_err());
        assert!(query(&"a".repeat(400)).is_ok());
        assert!(query("a\u{0}b").is_err());
        assert_eq!(count(&Value::Null), Ok(5));
        assert_eq!(count(&json!(10)), Ok(10));
        assert!(count(&json!(0)).is_err());
        assert!(count(&json!(11)).is_err());
        assert!(count(&json!(2.5)).is_err());
        assert!(count(&json!("3")).is_err());
    }

    #[test]
    fn stays_inside_the_connection_path_scope() {
        let ok = prepare(
            "https://search.example/api",
            &["/search".into()],
            "a b&c",
            3,
        )
        .unwrap();
        assert_eq!(
            ok.url(),
            "https://search.example/api/search?q=a+b%26c&count=3&format=json"
        );
        assert_eq!(
            safe_destination(ok.url()),
            "https://search.example/api/search"
        );
        assert!(matches!(
            prepare("https://search.example", &["/v1/*".into()], "x", 1),
            Err(ScopeError::Path)
        ));
    }

    #[test]
    fn parses_both_shapes_and_bounds_results() {
        let searx = json!({"results":[
            {"title":"<b>One</b> &amp; more","url":"https://a.example/1#frag","content":"first\nsnippet"},
            {"title":"Two","url":"javascript:alert(1)","content":"bad"},
            {"title":"Three","url":"https://user:pw@c.example/","content":"creds"},
            {"title":"Four","url":"https://d.example/4","content":"fourth"},
            {"title":"Five","url":"https://e.example/5","content":"fifth"}
        ]});
        let p = parse(&reply(200, &searx.to_string()), 2).unwrap();
        assert_eq!(
            p.hits,
            vec![
                Hit {
                    title: "One & more".into(),
                    url: "https://a.example/1".into(),
                    snippet: "first snippet".into()
                },
                Hit {
                    title: "Four".into(),
                    url: "https://d.example/4".into(),
                    snippet: "fourth".into()
                },
            ]
        );
        assert_eq!(p.dropped, 3);
        let brave = json!({"web":{"results":[{"title":"B","url":"https://b.example/","description":"<strong>d</strong>"}]}});
        let p = parse(&reply(200, &brave.to_string()), 5).unwrap();
        assert_eq!(p.hits[0].snippet, "d");
        assert!(
            parse(&reply(200, r#"{"results":[]}"#), 5)
                .unwrap()
                .hits
                .is_empty()
        );
    }

    #[test]
    fn classifies_every_unusable_reply() {
        assert_eq!(
            parse(&reply(302, ""), 5).unwrap_err(),
            Outcome::RedirectDenied
        );
        assert_eq!(
            parse(&reply(401, ""), 5).unwrap_err(),
            Outcome::CredentialRejected
        );
        assert_eq!(
            parse(&reply(500, ""), 5).unwrap_err(),
            Outcome::ProviderError
        );
        assert_eq!(
            parse(&reply(200, "<html>"), 5).unwrap_err(),
            Outcome::MalformedResponse
        );
        assert_eq!(
            parse(&reply(200, r#"{"items":[]}"#), 5).unwrap_err(),
            Outcome::MalformedResponse
        );
        let mut cut = reply(200, r#"{"results":["#);
        cut.truncated = true;
        assert_eq!(parse(&cut, 5).unwrap_err(), Outcome::ByteLimit);
        assert_eq!(
            network(&Failure::Refused("private".into())),
            Outcome::DestinationDenied
        );
        assert_eq!(
            network(&Failure::Unavailable("no response within 10000 ms".into())),
            Outcome::Timeout
        );
        assert!(!Outcome::DestinationDenied.requested());
        assert!(Outcome::RedirectDenied.requested());
    }
}
