//! Apply each server's variable defaults using WHATWG URL parsing without contacting a host.
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;
use url::Url;

static VARIABLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{([-_a-zA-Z0-9:.\[\]]+)\}").unwrap());
static PROTOCOL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-z][a-z0-9+.\-]*://").unwrap());
static BASE: LazyLock<Url> = LazyLock::new(|| Url::parse("https://example.com").unwrap());

fn valid(server: &Value, template: &str) -> bool {
    let mut url = String::new();
    let mut rest = 0;
    for captures in VARIABLE.captures_iter(template) {
        let token = captures.get(0).unwrap();
        let name = &captures[1];
        let value = match server["variables"]
            .get(name)
            .and_then(|v| v["default"].as_str())
        {
            Some(value) => value.to_owned(),
            // An undeclared runtime variable makes the resulting URL unknown until deployment.
            None if !matches!(
                name,
                "constructor"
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
            ) =>
            {
                return true;
            }
            None => format!(
                "function {}() {{ [native code] }}",
                if name == "constructor" {
                    "Object"
                } else {
                    name
                }
            ),
        };
        if url.len() + token.start() - rest + value.len() > 8 * 1024 * 1024 {
            return false;
        }
        url.push_str(&template[rest..token.start()]);
        url.push_str(&value);
        rest = token.end();
    }
    url.push_str(&template[rest..]);
    if url.starts_with(['?', '#']) {
        return BASE.join(&url).is_ok();
    }
    let trimmed = url.strip_suffix('/').unwrap_or(&url);
    if trimmed.is_empty() || (trimmed.starts_with('/') && !trimmed.starts_with("//")) {
        return true;
    }
    let normalized = if url.starts_with("//") {
        format!("https:{trimmed}")
    } else if PROTOCOL.is_match(url.trim()) {
        trimmed.to_owned()
    } else {
        format!("https://{trimmed}")
    };
    BASE.join(&normalized).is_ok()
}

pub(super) fn errors(holder: &Value, path: &str, errors: &mut Vec<String>) {
    for (i, server) in holder["servers"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        if let Some(template) = server["url"].as_str()
            && !valid(server, template)
        {
            errors.push(format!(
                "`{path}/servers/{i}/url` is not a valid server URL: `{template}`."
            ));
        }
    }
}
