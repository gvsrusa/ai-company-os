//! Check the URL after substituting server variable defaults, without resolving the host.
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;
use url::Url;

static VARIABLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{([-_a-zA-Z0-9:.\[\]]+)\}").unwrap());
static PROTOCOL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-z][a-z0-9+.\-]*://").unwrap());
static BASE: LazyLock<Url> = LazyLock::new(|| Url::parse("https://example.com").unwrap());

pub(super) fn valid(holder: &Value) -> bool {
    holder["servers"]
        .as_array()
        .into_iter()
        .flatten()
        .all(|server| {
            let Some(template) = server["url"].as_str() else {
                return false;
            };
            let mut resolved = String::new();
            let mut rest = 0;
            for caps in VARIABLE.captures_iter(template) {
                let token = caps.get(0).unwrap();
                let name = &caps[1];
                let Some(value) = server["variables"]
                    .get(name)
                    .and_then(|v| v["default"].as_str())
                else {
                    // These names also exist on ordinary JavaScript objects even if the API did
                    // not declare them. Defer their interpretation to the compatibility parser.
                    return !matches!(
                        name,
                        "constructor"
                            | "__proto__"
                            | "toString"
                            | "valueOf"
                            | "isPrototypeOf"
                            | "propertyIsEnumerable"
                            | "toLocaleString"
                            | "hasOwnProperty"
                            | "__defineGetter__"
                            | "__defineSetter__"
                            | "__lookupGetter__"
                            | "__lookupSetter__"
                    );
                };
                if resolved.len() + token.start() - rest + value.len() > 2 * 1024 * 1024 {
                    return false;
                }
                resolved.push_str(&template[rest..token.start()]);
                resolved.push_str(value);
                rest = token.end();
            }
            resolved.push_str(&template[rest..]);
            if resolved.starts_with(['?', '#']) {
                return BASE.join(&resolved).is_ok();
            }
            let url = resolved.strip_suffix('/').unwrap_or(&resolved);
            if url.is_empty() || (url.starts_with('/') && !url.starts_with("//")) {
                return true;
            }
            let candidate = if resolved.starts_with("//") {
                format!("https:{url}")
            } else if PROTOCOL.is_match(resolved.trim()) {
                url.to_owned()
            } else {
                format!("https://{url}")
            };
            // Leave Unicode host and non-standard protocol differences between URL implementations
            // to the compatibility parser. Variable defaults and ordinary HTTP URLs are deterministic.
            candidate.is_ascii()
                && Url::parse(&candidate).is_ok_and(|url| {
                    matches!(url.scheme(), "http" | "https") && url.host().is_some()
                })
        })
}
