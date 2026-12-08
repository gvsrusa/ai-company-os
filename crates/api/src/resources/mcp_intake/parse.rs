//! Parse MCP server definitions as data. Nothing here runs a process, resolves a name or sends a
//! request: a definition becomes a sanitized candidate and a disposition. Commands, arguments,
//! environment values, header values, URL credentials and query strings never leave this module.
use serde_json::{Map, Value, json};
use std::net::IpAddr;
use url::{Host, Url};

/// The most server definitions one manifest may hold.
pub(super) const MAX_ENTRIES: usize = 50;
/// The largest pasted document, in bytes.
pub(super) const MAX_DOCUMENT: usize = 64 * 1024;

/// Fields a JSON definition may carry. Anything else is skipped as an unknown field.
const KNOWN: [&str; 7] = ["type", "url", "command", "args", "env", "headers", "cwd"];

#[derive(Debug, PartialEq, Eq)]
pub(super) enum DocumentError {
    TooLarge,
    NotJson,
    NotObject,
    NoServers,
    BothServerKeys,
    ServersNotObject,
    Empty,
    TooMany,
}

impl DocumentError {
    pub(super) fn message(&self) -> &'static str {
        match self {
            Self::TooLarge => "must be at most 65536 bytes",
            Self::NotJson => "is not valid JSON",
            Self::NotObject => "must be a JSON object",
            Self::NoServers => "must contain an mcpServers (or servers) object",
            Self::BothServerKeys => "must contain mcpServers or servers, not both",
            Self::ServersNotObject => "mcpServers must be an object of named definitions",
            Self::Empty => "contains no server definitions",
            Self::TooMany => "must contain at most 50 server definitions",
        }
    }
}

/// The named definitions of a pasted document, in document order.
pub(super) fn entries(document: &str) -> Result<Vec<(String, Value)>, DocumentError> {
    if document.len() > MAX_DOCUMENT {
        return Err(DocumentError::TooLarge);
    }
    let root: Value = serde_json::from_str(document).map_err(|_| DocumentError::NotJson)?;
    let root = root.as_object().ok_or(DocumentError::NotObject)?;
    let servers = match (root.get("mcpServers"), root.get("servers")) {
        (Some(_), Some(_)) => return Err(DocumentError::BothServerKeys),
        (Some(v), None) | (None, Some(v)) => v,
        (None, None) => return Err(DocumentError::NoServers),
    };
    let servers = servers.as_object().ok_or(DocumentError::ServersNotObject)?;
    if servers.is_empty() {
        return Err(DocumentError::Empty);
    }
    if servers.len() > MAX_ENTRIES {
        return Err(DocumentError::TooMany);
    }
    Ok(servers
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect())
}

/// One candidate before aliases are checked against each other and the company.
#[derive(Debug, Clone)]
pub(super) struct Draft {
    pub(super) name: String,
    pub(super) alias: Option<String>,
    pub(super) transport: Option<&'static str>,
    pub(super) endpoint: Option<String>,
    pub(super) private: bool,
    pub(super) skip: Option<(&'static str, String)>,
}

/// A display name with only letters, digits, spaces and `_ . -`, at most 64 characters.
fn display(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, ' ' | '_' | '.' | '-'))
        .take(64)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "Unnamed server".into()
    } else {
        trimmed.to_owned()
    }
}

/// A connection alias (`^[a-z][a-z0-9-]{1,30}$`) derived from a definition name.
pub(super) fn alias(name: &str) -> Option<String> {
    let mut out = String::new();
    for c in name.chars() {
        let c = c.to_ascii_lowercase();
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let mut out = out.trim_matches('-').to_owned();
    if out.as_bytes().first().is_some_and(u8::is_ascii_digit) {
        out = format!("mcp-{out}");
    }
    out.truncate(31);
    let out = out.trim_end_matches('-').to_owned();
    (out.len() >= 2 && out.as_bytes()[0].is_ascii_lowercase()).then_some(out)
}

/// A field name safe to show (letters, `_` and `-` only, at most 24 characters: anything with
/// digits or other characters may be a pasted key), or a generic label.
fn field_label(key: &str) -> String {
    if (1..=24).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_alphabetic() || b == b'_' || b == b'-')
    {
        key.to_owned()
    } else {
        "with an unrecognized name".into()
    }
}

fn private_host(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(d)) => {
            let d = d.to_ascii_lowercase();
            d == "localhost" || d.ends_with(".localhost") || d.ends_with(".local")
        }
        Some(Host::Ipv4(ip)) => {
            let ip = IpAddr::V4(ip);
            ip.is_loopback() || ip.is_unspecified() || is_private(ip)
        }
        Some(Host::Ipv6(ip)) => {
            let ip = IpAddr::V6(ip);
            ip.is_loopback() || ip.is_unspecified() || is_private(ip)
        }
        None => true,
    }
}

fn is_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_private() || v4.is_link_local() || v4.octets()[0] == 100,
        IpAddr::V6(v6) => {
            let s = v6.segments()[0];
            (s & 0xfe00) == 0xfc00 || (s & 0xffc0) == 0xfe80
        }
    }
}

/// The sanitized endpoint (origin and path) of a definition's URL, whether it needs a private
/// network, or the reason it cannot be imported. Credentials and query strings are never kept.
pub(super) fn endpoint(raw: &str) -> Result<(String, bool), (&'static str, String)> {
    let invalid = || {
        (
            "invalid_url",
            "The URL is missing or is not an absolute http or https URL.".to_owned(),
        )
    };
    if raw.len() > 1000 {
        return Err(invalid());
    }
    let url = Url::parse(raw).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
        return Err(invalid());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err((
            "embedded_secret",
            "The URL embeds credentials. They are never imported: authorize with OAuth or attach a stored credential after import.".into(),
        ));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err((
            "embedded_secret",
            "The URL has a query string or fragment, which can carry tokens and is never imported. Remove it, then authorize with OAuth or a stored credential.".into(),
        ));
    }
    let path = url.path();
    if path.len() > 500
        || !path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._~!$&'()*+,;=:@%/-".contains(&b))
    {
        return Err(invalid());
    }
    let clean = format!("{}{}", url.origin().ascii_serialization(), path);
    let private = url.scheme() == "http" || private_host(&url);
    Ok((clean, private))
}

fn nonempty(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Object(o)) => !o.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

const COMMAND: &str = "Runs a local command. Commands, arguments and environment values are never imported; a stdio server runs only on an enrolled private worker whose allowlist names it.";
const HEADERS: &str = "Has inline headers, which can carry credentials and are never imported. Import it without them, then authorize with OAuth or attach a stored credential.";

fn transport_of(kind: &str) -> Result<&'static str, (&'static str, String)> {
    match kind {
        "http" | "streamable-http" | "streamableHttp" | "streamable_http" => Ok("streamable_http"),
        "sse" => Err((
            "unsupported_transport",
            "Uses the legacy SSE transport. This deployment connects to Streamable HTTP servers only.".into(),
        )),
        "ws" | "websocket" => Err((
            "unsupported_transport",
            "Uses a WebSocket transport. This deployment connects to Streamable HTTP servers only.".into(),
        )),
        _ => Err((
            "unsupported_transport",
            "Names a transport this deployment does not know. Only Streamable HTTP is supported.".into(),
        )),
    }
}

/// Classify one pasted definition. Pure: reads only `value`.
pub(super) fn classify_json(name: &str, value: &Value) -> Draft {
    let mut draft = Draft {
        name: display(name),
        alias: alias(name),
        transport: None,
        endpoint: None,
        private: false,
        skip: None,
    };
    let Some(obj) = value.as_object() else {
        draft.skip = Some((
            "invalid_entry",
            "The definition is not a JSON object.".into(),
        ));
        return draft;
    };
    let kind = obj.get("type").and_then(Value::as_str);
    if obj.contains_key("command") || kind == Some("stdio") {
        draft.transport = Some("stdio");
        draft.skip = Some(("command_entry", COMMAND.into()));
        return draft;
    }
    if let Some(unknown) = obj.keys().find(|k| !KNOWN.contains(&k.as_str())) {
        draft.skip = Some((
            "unknown_field",
            format!(
                "Has an unknown field {}; only type, url, command, args, env, headers and cwd are read.",
                field_label(unknown)
            ),
        ));
        return draft;
    }
    if obj.get("type").is_some_and(|t| !t.is_string()) {
        draft.skip = Some(("invalid_entry", "The type field is not a string.".into()));
        return draft;
    }
    match transport_of(kind.unwrap_or("http")) {
        Ok(t) => draft.transport = Some(t),
        Err(skip) => {
            draft.transport = Some(match kind {
                Some("sse") => "sse",
                Some("ws" | "websocket") => "websocket",
                _ => "unknown",
            });
            draft.skip = Some(skip);
            return draft;
        }
    }
    if nonempty(obj.get("headers")) {
        draft.skip = Some(("embedded_secret", HEADERS.into()));
        return draft;
    }
    if nonempty(obj.get("env")) || nonempty(obj.get("args")) || nonempty(obj.get("cwd")) {
        draft.skip = Some((
            "embedded_secret",
            "Has environment values, arguments or a working directory, which are never imported for a remote server.".into(),
        ));
        return draft;
    }
    let Some(url) = obj.get("url").and_then(Value::as_str) else {
        draft.skip = Some((
            "invalid_url",
            "Has no url; a Streamable HTTP server needs one.".into(),
        ));
        return draft;
    };
    match endpoint(url) {
        Ok((clean, private)) => {
            draft.endpoint = Some(clean);
            draft.private = private;
        }
        Err(skip) => draft.skip = Some(skip),
    }
    draft
}

/// Classify one entry of an installation's sanitized report (already validated by the database
/// constraint and by `report::validate`).
pub(super) fn classify_detected(entry: &Map<String, Value>) -> Draft {
    let name = entry["name"].as_str().unwrap_or_default();
    let mut draft = Draft {
        name: display(name),
        alias: alias(name),
        transport: None,
        endpoint: None,
        private: false,
        skip: None,
    };
    let transport = entry["transport"].as_str().unwrap_or("unknown");
    if entry["hasCommand"] == true || transport == "stdio" {
        draft.transport = Some("stdio");
        draft.skip = Some(("command_entry", COMMAND.into()));
        return draft;
    }
    match transport_of(if transport == "streamable_http" {
        "http"
    } else {
        transport
    }) {
        Ok(t) => draft.transport = Some(t),
        Err(skip) => {
            draft.transport = Some(match transport {
                "sse" => "sse",
                "websocket" => "websocket",
                _ => "unknown",
            });
            draft.skip = Some(skip);
            return draft;
        }
    }
    if entry["hasHeaders"] == true {
        draft.skip = Some(("embedded_secret", HEADERS.into()));
        return draft;
    }
    if entry["hasEnv"] == true {
        draft.skip = Some((
            "embedded_secret",
            "Has environment values on the host, which are never imported.".into(),
        ));
        return draft;
    }
    match entry["endpoint"].as_str().map(endpoint) {
        Some(Ok((clean, private))) => {
            draft.endpoint = Some(clean);
            draft.private = private;
        }
        Some(Err(skip)) => draft.skip = Some(skip),
        None => {
            draft.skip = Some((
                "invalid_url",
                "Has no url; a Streamable HTTP server needs one.".into(),
            ));
        }
    }
    draft
}

/// The candidates of a manifest: aliases checked against each other and the company's existing
/// connections, and the private-network policy applied. Keys are `e1`, `e2`, … in order.
pub(super) fn finish(drafts: Vec<Draft>, existing: &[String], private_ok: bool) -> Vec<Value> {
    let mut seen: Vec<String> = Vec::new();
    drafts
        .into_iter()
        .enumerate()
        .map(|(i, mut d)| {
            if d.skip.is_none() {
                match &d.alias {
                    None => {
                        d.skip = Some((
                            "invalid_name",
                            "Its name gives no usable alias (2–31 letters, digits or hyphens, starting with a letter).".into(),
                        ));
                    }
                    Some(a) if seen.contains(a) => {
                        d.skip = Some((
                            "duplicate_alias",
                            format!("Another definition in this manifest also becomes mcp:{a}."),
                        ));
                    }
                    Some(a) if existing.contains(a) => {
                        d.skip = Some((
                            "duplicate_alias",
                            format!("This company already has a connection named mcp:{a}."),
                        ));
                    }
                    Some(_) if d.private && !private_ok => {
                        d.skip = Some((
                            "policy_denied",
                            "Uses plain http or a private or loopback address. Only an owner, on a deployment that allows private integration targets, can import it.".into(),
                        ));
                    }
                    Some(_) => {}
                }
            }
            if d.skip.is_none()
                && let Some(a) = &d.alias
            {
                seen.push(a.clone());
            }
            let (disposition, reason, detail) = match d.skip {
                None => (
                    "importable",
                    Value::Null,
                    "Valid. After import, authorize it and test the transport.".to_owned(),
                ),
                Some((reason, detail)) => ("skipped", json!(reason), detail),
            };
            json!({
                "key": format!("e{}", i + 1),
                "name": d.name,
                "alias": if disposition == "importable" { json!(d.alias) } else { Value::Null },
                "transport": d.transport,
                "endpoint": if disposition == "importable" { json!(d.endpoint) } else { Value::Null },
                "requiresPrivateNetwork": disposition == "importable" && d.private,
                "disposition": disposition,
                "reason": reason,
                "detail": detail,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one(name: &str, v: Value) -> Value {
        finish(vec![classify_json(name, &v)], &[], false)
            .pop()
            .unwrap()
    }

    #[test]
    fn reads_only_named_definitions() {
        assert_eq!(entries("not json"), Err(DocumentError::NotJson));
        assert_eq!(entries("[]"), Err(DocumentError::NotObject));
        assert_eq!(entries("{}"), Err(DocumentError::NoServers));
        assert_eq!(
            entries(r#"{"mcpServers":{},"servers":{}}"#),
            Err(DocumentError::BothServerKeys)
        );
        assert_eq!(
            entries(r#"{"mcpServers":[]}"#),
            Err(DocumentError::ServersNotObject)
        );
        assert_eq!(entries(r#"{"mcpServers":{}}"#), Err(DocumentError::Empty));
        let big = format!(r#"{{"mcpServers":{{"a":"{}"}}}}"#, "x".repeat(MAX_DOCUMENT));
        assert_eq!(entries(&big), Err(DocumentError::TooLarge));
        let many: Map<String, Value> = (0..51).map(|i| (format!("s{i}"), json!({}))).collect();
        assert_eq!(
            entries(&json!({ "mcpServers": many }).to_string()),
            Err(DocumentError::TooMany)
        );
        let ok = entries(r#"{"servers":{"b":{},"a":{}}}"#).unwrap();
        assert_eq!(ok[0].0, "b");
    }

    #[test]
    fn imports_a_streamable_http_server() {
        let c = one(
            "Docs Server",
            json!({"type":"http","url":"https://mcp.example.com/mcp"}),
        );
        assert_eq!(c["disposition"], "importable");
        assert_eq!(c["alias"], "docs-server");
        assert_eq!(c["endpoint"], "https://mcp.example.com/mcp");
        assert_eq!(c["transport"], "streamable_http");
        assert_eq!(c["requiresPrivateNetwork"], false);
    }

    #[test]
    fn never_reflects_secrets_or_commands() {
        let cases = [
            (
                json!({"command":"rm","args":["-rf","/home/me"],"env":{"TOKEN":"s3cr3t"}}),
                "command_entry",
            ),
            (
                json!({"type":"http","url":"https://h.example/mcp","headers":{"Authorization":"Bearer s3cr3t"}}),
                "embedded_secret",
            ),
            (
                json!({"url":"https://user:s3cr3t@h.example/mcp"}),
                "embedded_secret",
            ),
            (
                json!({"url":"https://h.example/mcp?token=s3cr3t"}),
                "embedded_secret",
            ),
            (
                json!({"url":"https://h.example/mcp","env":{"K":"s3cr3t"}}),
                "embedded_secret",
            ),
            (
                json!({"type":"sse","url":"https://h.example/sse?key=s3cr3t"}),
                "unsupported_transport",
            ),
            (
                json!({"url":"https://h.example/mcp","s3cr3t":true}),
                "unknown_field",
            ),
            (json!({"url":"ftp://h.example/s3cr3t"}), "invalid_url"),
            (json!("s3cr3t"), "invalid_entry"),
        ];
        for (v, reason) in cases {
            let c = one("x1", v.clone());
            assert_eq!(c["reason"], reason, "{v}");
            let text = c.to_string();
            assert!(!text.contains("s3cr3t"), "{text}");
            assert!(!text.contains("/home/me"), "{text}");
            assert!(!text.contains("-rf"), "{text}");
        }
    }

    #[test]
    fn applies_aliases_and_private_policy() {
        let drafts = vec![
            classify_json("Docs", &json!({"url":"https://a.example/mcp"})),
            classify_json("docs", &json!({"url":"https://b.example/mcp"})),
            classify_json("wiki", &json!({"url":"https://c.example/mcp"})),
            classify_json("local", &json!({"url":"http://127.0.0.1:9/mcp"})),
            classify_json("!", &json!({"url":"https://d.example/mcp"})),
        ];
        let out = finish(drafts.clone(), &["wiki".into()], false);
        let reasons: Vec<_> = out.iter().map(|c| c["reason"].clone()).collect();
        assert_eq!(
            reasons,
            vec![
                Value::Null,
                json!("duplicate_alias"),
                json!("duplicate_alias"),
                json!("policy_denied"),
                json!("invalid_name")
            ]
        );
        let out = finish(drafts, &[], true);
        assert_eq!(out[3]["disposition"], "importable");
        assert_eq!(out[3]["requiresPrivateNetwork"], true);
        assert_eq!(out[4]["key"], "e5");
    }

    #[test]
    fn derives_aliases() {
        assert_eq!(alias("GitHub Issues").as_deref(), Some("github-issues"));
        assert_eq!(alias("1password").as_deref(), Some("mcp-1password"));
        assert_eq!(alias("a"), None);
        assert_eq!(alias("--").as_deref(), None);
        assert_eq!(alias(&"x".repeat(80)).map(|a| a.len()), Some(31));
    }

    #[test]
    fn classifies_detected_entries() {
        let e = |t: &str, ep: Value, cmd: bool, env: bool, headers: bool| {
            let v = json!({"source":"claude_code_user","name":"docs","transport":t,"endpoint":ep,
                           "hasCommand":cmd,"hasEnv":env,"hasHeaders":headers});
            finish(vec![classify_detected(v.as_object().unwrap())], &[], false)
                .pop()
                .unwrap()["reason"]
                .clone()
        };
        assert_eq!(
            e(
                "streamable_http",
                json!("https://a.example/mcp"),
                false,
                false,
                false
            ),
            Value::Null
        );
        assert_eq!(
            e("stdio", Value::Null, true, true, false),
            json!("command_entry")
        );
        assert_eq!(
            e("sse", json!("https://a.example/sse"), false, false, false),
            json!("unsupported_transport")
        );
        assert_eq!(
            e(
                "streamable_http",
                json!("https://a.example/mcp"),
                false,
                false,
                true
            ),
            json!("embedded_secret")
        );
    }
}
