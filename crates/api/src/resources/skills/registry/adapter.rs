//! ADR-0234: the read-only public skill registry adapter. **Not yet qualified.** Until a permitted
//! live registry passes qualification (real bytes, digest and provenance), this adapter talks only
//! to a loopback stand-in named by `SKILL_REGISTRY_URL`, and only where loopback integration
//! targets are allowed (development and test). Any other base URL, including a real public
//! registry, leaves the registry unavailable.
//!
//! Protocol (`skill-registry-v1`, GET only, no credentials, cookies or body):
//! - `GET {base}/v1/skills?q=<terms>`: search results.
//! - `GET {base}/v1/skills/{package}`: one package with its versions, the digest the registry
//!   lists for each, and an optional reputation value with its source and observation time.
//! - `GET {base}/v1/skills/{package}/{version}/archive`: the version's ZIP bytes.
//!
//! The only caller-supplied values that leave the deployment are the explicit search terms and the
//! selected package/version locator. Redirects are followed only within the approved origin (at
//! most three); every response is size- and time-bounded.
use crate::{App, http::Problem};
use axum::http::StatusCode;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{sync::LazyLock, time::Duration};

/// How long one registry request may take.
const TIMEOUT: Duration = Duration::from_secs(10);
/// Largest listing (search or package) read.
pub(super) const LISTING_BYTES: usize = 256 * 1024;
/// Largest archive downloaded: the 06b intake's input ceiling.
pub(super) const ARCHIVE_BYTES: usize = 512 * 1024;
/// Same-origin redirects followed before giving up.
const REDIRECTS: usize = 3;
/// Search results kept.
pub(super) const RESULTS_MAX: usize = 25;
/// Versions kept per package.
pub(super) const VERSIONS_MAX: usize = 100;

static PACKAGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9._-]{0,99}$").unwrap());
static VERSION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$").unwrap());
static REGISTRY_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9-]{1,62}$").unwrap());
static DIGEST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^sha256:[0-9a-f]{64}$").unwrap());

pub(super) fn valid_package(s: &str) -> bool {
    PACKAGE.is_match(s) && !s.contains("..")
}
pub(super) fn valid_version(s: &str) -> bool {
    VERSION.is_match(s)
}
pub(super) fn valid_digest(s: &str) -> bool {
    DIGEST.is_match(s)
}

pub(super) struct Registry {
    pub id: String,
    base: url::Url,
    client: reqwest::Client,
}

/// The registry for this deployment, or none while no registry is qualified for it.
pub(super) fn registry(app: &App) -> Option<Registry> {
    let raw = std::env::var("SKILL_REGISTRY_URL").ok()?;
    let base = url::Url::parse(raw.trim()).ok()?;
    let id = std::env::var("SKILL_REGISTRY_ID").unwrap_or_else(|_| "stand-in".into());
    if !app.loopback_integrations || !stand_in(&base) || !REGISTRY_ID.is_match(&id) {
        return None;
    }
    Some(Registry {
        id,
        base,
        client: app.provider_http.clone()?,
    })
}

/// A local stand-in: plain loopback host, no credentials, query or fragment.
fn stand_in(u: &url::Url) -> bool {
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

/// Why a registry request produced nothing usable.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Fault {
    /// Not configured, not reachable, timed out or a server error: retry later.
    Unavailable,
    /// A redirect left the approved registry origin, or there were too many.
    Redirect,
    /// The registry does not list it (404).
    NotFound,
    /// The answer is malformed or exceeds its bound.
    Invalid(String),
}

pub(super) fn unavailable() -> Problem {
    Problem::Refused(
        StatusCode::SERVICE_UNAVAILABLE,
        "skill_registry_unavailable",
        "The public skill registry is not available in this deployment right now. Nothing was sent or imported. Try again later, or upload the package instead.".into(),
    )
}

impl Fault {
    pub(super) fn problem(self) -> Problem {
        match self {
            Self::Unavailable => unavailable(),
            Self::Redirect => Problem::Refused(
                StatusCode::BAD_GATEWAY,
                "skill_registry_redirect_refused",
                "The registry redirected the request away from its approved address. Nothing was imported.".into(),
            ),
            Self::NotFound => Problem::Missing,
            Self::Invalid(why) => Problem::Refused(
                StatusCode::BAD_GATEWAY,
                "skill_registry_response_invalid",
                format!("The registry's answer could not be used: {why}. Nothing was imported."),
            ),
        }
    }
}

/// The origin (`scheme://host:port`) of a URL.
fn origin(u: &url::Url) -> String {
    u.origin().ascii_serialization()
}

impl Registry {
    /// The approved origin, as recorded in provenance.
    pub(super) fn origin(&self) -> String {
        origin(&self.base)
    }

    /// `{base}/v1/skills[/segments…]` with each segment percent-encoded.
    fn url(&self, segments: &[&str], query: Option<(&str, &str)>) -> url::Url {
        let mut u = self.base.clone();
        {
            let mut p = u.path_segments_mut().expect("http(s) base");
            p.pop_if_empty().push("v1").push("skills");
            for s in segments {
                p.push(s);
            }
        }
        if let Some((k, v)) = query {
            u.query_pairs_mut().append_pair(k, v);
        }
        u
    }

    /// One bounded GET, following same-origin redirects only.
    async fn get(&self, mut url: url::Url, accept: &str, max: usize) -> Result<Vec<u8>, Fault> {
        let approved = origin(&self.base);
        for _ in 0..=REDIRECTS {
            let res = self
                .client
                .get(url.clone())
                .header(reqwest::header::ACCEPT, accept)
                .timeout(TIMEOUT)
                .send()
                .await
                .map_err(|_| Fault::Unavailable)?;
            let status = res.status();
            if status.is_redirection() {
                let next = res
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|l| url.join(l).ok())
                    .ok_or(Fault::Redirect)?;
                if origin(&next) != approved
                    || !next.username().is_empty()
                    || next.password().is_some()
                {
                    return Err(Fault::Redirect);
                }
                url = next;
                continue;
            }
            return match status.as_u16() {
                200 => read(res, max).await,
                404 | 410 => Err(Fault::NotFound),
                s if s >= 500 || s == 429 || s == 408 => Err(Fault::Unavailable),
                s => Err(Fault::Invalid(format!("it answered HTTP {s}"))),
            };
        }
        Err(Fault::Redirect)
    }

    async fn json(&self, url: url::Url) -> Result<Map<String, Value>, Fault> {
        let bytes = self.get(url, "application/json", LISTING_BYTES).await?;
        match serde_json::from_slice::<Value>(&bytes) {
            Ok(Value::Object(m)) => Ok(m),
            _ => Err(Fault::Invalid("it is not a JSON object".into())),
        }
    }

    /// Search by the explicit terms only.
    pub(super) async fn search(&self, terms: &str) -> Result<(Vec<Value>, usize), Fault> {
        let body = self.json(self.url(&[], Some(("q", terms)))).await?;
        Ok(search_results(&body))
    }

    /// One package's versions and reputation.
    pub(super) async fn package(&self, package: &str) -> Result<Value, Fault> {
        let body = self.json(self.url(&[package], None)).await?;
        package_detail(&body, package)
    }

    /// One version's archive bytes (bounded).
    pub(super) async fn archive(&self, package: &str, version: &str) -> Result<Vec<u8>, Fault> {
        self.get(
            self.url(&[package, version, "archive"], None),
            "application/zip",
            ARCHIVE_BYTES,
        )
        .await
    }
}

/// The body, refused as soon as it exceeds `max` bytes (declared or actual).
async fn read(mut res: reqwest::Response, max: usize) -> Result<Vec<u8>, Fault> {
    let too_large = || Fault::Invalid(format!("it is larger than {max} bytes"));
    if res.content_length().is_some_and(|n| n > max as u64) {
        return Err(too_large());
    }
    let mut out = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| Fault::Unavailable)? {
        if out.len() + chunk.len() > max {
            return Err(too_large());
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// Bounded, control-free text.
fn text(v: Option<&Value>, min: usize, max: usize) -> Option<String> {
    let s = v?.as_str()?.trim();
    let n = s.chars().count();
    ((min..=max).contains(&n) && !s.chars().any(char::is_control)).then(|| s.to_owned())
}

/// An RFC 3339 instant as `YYYY-MM-DDTHH:MM:SS.mmmZ`.
pub(super) fn instant(v: Option<&Value>) -> Option<String> {
    let t = chrono::DateTime::parse_from_rfc3339(v?.as_str()?).ok()?;
    Some(
        t.with_timezone(&chrono::Utc)
            .format("%Y-%m-%dT%H:%M:%S%.3fZ")
            .to_string(),
    )
}

/// Search results that are well-formed skill packages, and how many others were omitted (other
/// kinds, malformed entries, or beyond the result limit).
pub(super) fn search_results(body: &Map<String, Value>) -> (Vec<Value>, usize) {
    let list = body
        .get("results")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut out = vec![];
    let mut omitted = 0;
    for r in &list {
        match result(r) {
            Some(v) if out.len() < RESULTS_MAX => out.push(v),
            _ => omitted += 1,
        }
    }
    (out, omitted)
}

fn result(r: &Value) -> Option<Value> {
    let o = r.as_object()?;
    if o.get("kind").is_some_and(|k| k != "skill") {
        return None;
    }
    let package = o.get("package")?.as_str().filter(|p| valid_package(p))?;
    let latest = o
        .get("latestVersion")?
        .as_str()
        .filter(|v| valid_version(v))?;
    Some(json!({
        "package": package,
        "name": text(o.get("name"), 1, 120)?,
        "description": text(o.get("description"), 0, 1000).unwrap_or_default(),
        "publisherClaim": text(o.get("publisher"), 1, 120)?,
        "latestVersion": latest,
    }))
}

/// A package with its listed versions (malformed ones omitted and counted) and its reputation,
/// or `unavailable` when the registry gives none (or an unusable one).
pub(super) fn package_detail(body: &Map<String, Value>, package: &str) -> Result<Value, Fault> {
    if body.get("package").and_then(Value::as_str) != Some(package) {
        return Err(Fault::Invalid("it describes another package".into()));
    }
    let name =
        text(body.get("name"), 1, 120).ok_or_else(|| Fault::Invalid("it has no name".into()))?;
    let publisher = text(body.get("publisher"), 1, 120)
        .ok_or_else(|| Fault::Invalid("it names no publisher".into()))?;
    let list = body
        .get("versions")
        .and_then(Value::as_array)
        .ok_or_else(|| Fault::Invalid("it lists no versions".into()))?;
    let mut versions: Vec<Value> = vec![];
    let mut omitted = 0;
    for v in list {
        let Some(o) = v.as_object() else {
            omitted += 1;
            continue;
        };
        let version = o.get("version").and_then(Value::as_str);
        let digest = o.get("digest").and_then(Value::as_str);
        let bytes = o.get("bytes").and_then(Value::as_u64);
        match (version, digest, bytes) {
            (Some(ver), Some(d), Some(b))
                if valid_version(ver)
                    && valid_digest(d)
                    && b > 0
                    && versions.len() < VERSIONS_MAX
                    && !versions.iter().any(|x| x["version"] == ver) =>
            {
                versions.push(json!({
                    "version": ver,
                    "upstreamDigest": d,
                    "bytes": b,
                    "tooLarge": b > ARCHIVE_BYTES as u64,
                    "publishedAt": instant(o.get("publishedAt")),
                    "yanked": o.get("yanked").and_then(Value::as_bool).unwrap_or(false),
                }));
            }
            _ => omitted += 1,
        }
    }
    Ok(json!({
        "package": package,
        "name": name,
        "description": text(body.get("description"), 0, 1000).unwrap_or_default(),
        "publisherClaim": publisher,
        "reputation": reputation(body.get("reputation")),
        "versions": versions,
        "omittedVersions": omitted,
    }))
}

/// `{state:"available", value, source, observedAt}` or `{state:"unavailable"}`.
pub(super) fn reputation(v: Option<&Value>) -> Value {
    let o = v.and_then(Value::as_object);
    let value = o
        .and_then(|o| o.get("value"))
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && (0.0..=1_000_000.0).contains(n));
    let source = o.and_then(|o| text(o.get("source"), 1, 120));
    let observed = o.and_then(|o| instant(o.get("observedAt")));
    match (value, source, observed) {
        (Some(value), Some(source), Some(observed)) => {
            json!({"state": "available", "value": value, "source": source, "observedAt": observed})
        }
        _ => json!({"state": "unavailable"}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_loopback_stand_ins_are_reachable() {
        let ok = |s: &str| stand_in(&url::Url::parse(s).unwrap());
        assert!(ok("http://127.0.0.1:4545"));
        assert!(ok("http://localhost:9/registry/"));
        assert!(ok("http://[::1]:80"));
        assert!(!ok("https://registry.example.com"));
        assert!(!ok("http://10.0.0.1"));
        assert!(!ok("http://user@127.0.0.1"));
        assert!(!ok("http://127.0.0.1/?token=1"));
    }

    #[test]
    fn locators_are_bounded() {
        assert!(valid_package("pdf-tools"));
        assert!(valid_package("a.b_c-1"));
        assert!(!valid_package("../etc"));
        assert!(!valid_package("a..b"));
        assert!(!valid_package("Upper"));
        assert!(!valid_package("scope/name"));
        assert!(valid_version("1.2.3-beta.1+build"));
        assert!(!valid_version("1.0/../x"));
        assert!(!valid_version(""));
    }

    #[test]
    fn urls_encode_each_segment() {
        let r = Registry {
            id: "stand-in".into(),
            base: url::Url::parse("http://127.0.0.1:9/reg/").unwrap(),
            client: reqwest::Client::new(),
        };
        assert_eq!(
            r.url(&["pdf", "1.0.0", "archive"], None).as_str(),
            "http://127.0.0.1:9/reg/v1/skills/pdf/1.0.0/archive"
        );
        assert_eq!(
            r.url(&[], Some(("q", "pdf & forms"))).as_str(),
            "http://127.0.0.1:9/reg/v1/skills?q=pdf+%26+forms"
        );
        assert_eq!(r.origin(), "http://127.0.0.1:9");
    }

    #[test]
    fn mixed_search_results_keep_only_skills() {
        let body = json!({"results": [
            {"package":"pdf","name":"PDF","description":"Forms","publisher":"Acme","latestVersion":"1.0.0"},
            {"kind":"plugin","package":"x","name":"X","publisher":"A","latestVersion":"1.0.0"},
            {"package":"../bad","name":"Bad","publisher":"A","latestVersion":"1.0.0"},
            {"package":"nover","name":"No version","publisher":"A"},
            "garbage"
        ]});
        let (r, omitted) = search_results(body.as_object().unwrap());
        assert_eq!(r.len(), 1);
        assert_eq!(r[0]["package"], "pdf");
        assert_eq!(r[0]["publisherClaim"], "Acme");
        assert_eq!(omitted, 4);
    }

    #[test]
    fn package_versions_and_reputation() {
        let d = format!("sha256:{}", "a".repeat(64));
        let body = json!({"package":"pdf","name":"PDF","publisher":"Acme",
            "versions":[
                {"version":"1.0.0","digest":d,"bytes":10,"publishedAt":"2026-01-02T03:04:05+01:00"},
                {"version":"1.0.0","digest":d,"bytes":10},
                {"version":"2.0.0","digest":"md5:x","bytes":10},
                {"version":"3.0.0","digest":d,"bytes":9_999_999,"yanked":true}
            ],
            "reputation":{"value":4.5,"source":"Registry stars","observedAt":"2026-12-01T00:00:00Z"}});
        let p = package_detail(body.as_object().unwrap(), "pdf").unwrap();
        assert_eq!(p["versions"].as_array().unwrap().len(), 2);
        assert_eq!(p["versions"][0]["publishedAt"], "2026-01-02T02:04:05.000Z");
        assert_eq!(p["versions"][1]["tooLarge"], true);
        assert_eq!(p["versions"][1]["yanked"], true);
        assert_eq!(p["omittedVersions"], 2);
        assert_eq!(p["reputation"]["state"], "available");
        assert_eq!(p["reputation"]["source"], "Registry stars");
        assert!(package_detail(body.as_object().unwrap(), "other").is_err());
    }

    #[test]
    fn absent_or_partial_reputation_is_unavailable() {
        assert_eq!(reputation(None)["state"], "unavailable");
        assert_eq!(
            reputation(Some(&json!({"value": 3, "source": "x"})))["state"],
            "unavailable"
        );
        assert_eq!(
            reputation(Some(
                &json!({"value": -1, "source": "x", "observedAt": "2026-01-01T00:00:00Z"})
            ))["state"],
            "unavailable"
        );
    }
}
