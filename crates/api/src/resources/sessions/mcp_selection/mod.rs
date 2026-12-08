//! Cowork 07d (ADR-0224 addendum): narrow MCP tools for one session and remove its runtime
//! configuration.
//!
//! The employee's MCP grant (07b) and the company execution policy stay the authority; a session
//! only narrows them for one employee. The effective set of a (session, employee) is the
//! intersection of: an active connection and its last discovery, the company policy, the
//! employee grant and the session subset (no stored selection is the legacy inherited subset;
//! an explicit empty subset permits zero MCP tools), and nothing once the session's MCP
//! configuration has ended. The execution worker checks that intersection again (with the run's
//! own authority) immediately before every MCP invocation (`auth.cowork_session_mcp_invocation`,
//! migration 0223).
//!
//! - `GET  /v1/cowork-sessions/{session}/mcp-selection/{agent}`: effective tools grouped by
//!   server, every exclusion and why, the selection revision and per-backend sync status.
//! - `PUT  …/mcp-selection/{agent}` (If-Match: selection revision, `"0"` while inherited): a new
//!   selection against the reviewed basis (employee version, policy version, discovery digest).
//!   Only the session owner or a manager with run authority (`run.start`).
//! - `GET/POST /v1/cowork-sessions/{session}/mcp-cleanup`: the end of the session's MCP
//!   configuration and its attributable, content-free cleanup receipt.
//!
//! Backends: `hosted` (the platform's own execution worker, Streamable HTTP) is configured by
//! reference: it reads the committed selection on every invocation, so its acknowledgement is the
//! commit itself. `codex_exec` (ADR-0229) is never configured: external harness MCP sync waits for
//! a qualified slice 12 backend, its acknowledgement and the broker fence; its MCP transport is
//! stdio only, so Streamable HTTP servers are reported `incompatible`.
mod read;
mod write;

use super::records;
use crate::resources::{Tx, sha256};
use crate::{App, http::Problem, tenants::issue};
use axum::{
    Router,
    routing::{get, put},
};
use serde_json::{Map, Value, json};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/cowork-sessions/{session_id}/mcp-selection/{agent_id}",
            put(write::update).get(read::show),
        )
        .route(
            "/v1/cowork-sessions/{session_id}/mcp-cleanup",
            get(read::cleanup).post(write::end),
        )
}

/// `agents.allowed_tools` holds at most this many names, so a subset never exceeds it.
pub(super) const MAX_TOOLS: usize = 30;
/// Company MCP servers shown per read (a company has a handful; the bound keeps the read small).
const SERVERS_MAX: i64 = 50;
/// The hosted execution worker's MCP transport and the harness adapter's (ADR-0229).
const HOSTED_TRANSPORTS: [&str; 1] = ["streamable_http"];
const CODEX_TRANSPORTS: [&str; 1] = ["stdio"];
/// Why the external harness backend is never configured by this build.
const EXTERNAL_DISABLED: &str = "external_sync_disabled";

/// One company MCP server as the resolver sees it.
#[derive(Debug, Clone)]
pub(super) struct Server {
    pub id: String,
    pub alias: String,
    pub display_name: String,
    pub status: String,
    /// Discovered tools in server order: name, description.
    pub discovered: Vec<(String, String)>,
    pub read_only: Vec<String>,
    /// The vault reference of its credential (never the secret).
    pub credential_ref: Option<String>,
}

impl Server {
    fn prefix(&self) -> String {
        format!("mcp:{}:", self.alias)
    }
    /// Every MCP server imported here speaks Streamable HTTP (ADR-0224).
    fn transport(&self) -> &'static str {
        "streamable_http"
    }
}

/// The session subset of one employee. `None` tools: inherited.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Subset {
    Inherited,
    Explicit(Vec<String>),
}

impl Subset {
    fn admits(&self, id: &str) -> bool {
        match self {
            Self::Inherited => true,
            Self::Explicit(t) => t.iter().any(|x| x == id),
        }
    }
    pub(super) fn mode(&self) -> &'static str {
        match self {
            Self::Inherited => "inherited",
            Self::Explicit(_) => "explicit",
        }
    }
    pub(super) fn tools(&self) -> Vec<String> {
        match self {
            Self::Inherited => Vec::new(),
            Self::Explicit(t) => t.clone(),
        }
    }
}

/// The facts one decision is made from.
pub(super) struct Facts<'a> {
    pub servers: &'a [Server],
    pub policy: &'a [String],
    pub granted: &'a [String],
    pub subset: &'a Subset,
    pub ended: bool,
}

/// One tool's decision: `None` is effective, otherwise the first exclusion.
pub(super) fn exclusion(f: &Facts, server: &Server, name: &str) -> Option<&'static str> {
    let id = format!("{}{name}", server.prefix());
    if f.ended {
        Some("session_ended")
    } else if !server.discovered.iter().any(|(n, _)| n == name) {
        Some("not_discovered")
    } else if server.status != "active" {
        Some("connection_inactive")
    } else if !f.policy.iter().any(|p| p == &id) {
        Some("policy_denies")
    } else if !f.granted.iter().any(|g| g == &id) {
        Some("not_granted")
    } else if !f.subset.admits(&id) {
        Some("deselected")
    } else {
        None
    }
}

/// Tools of each server (discovered, then granted names the server no longer offers), with
/// their decision; and the effective set (sorted tool ids).
pub(super) fn resolve(f: &Facts) -> (Vec<Value>, Vec<String>) {
    let mut effective = Vec::new();
    let mut groups = Vec::new();
    for s in f.servers {
        let p = s.prefix();
        let mut names: Vec<(String, Option<String>)> = s
            .discovered
            .iter()
            .map(|(n, d)| (n.clone(), Some(d.clone())))
            .collect();
        for g in f.granted.iter().filter_map(|g| g.strip_prefix(&p)) {
            if !names.iter().any(|(n, _)| n == g) {
                names.push((g.to_owned(), None));
            }
        }
        let mut tools = Vec::new();
        for (name, description) in names {
            let id = format!("{p}{name}");
            let why = exclusion(f, s, &name);
            if why.is_none() {
                effective.push(id.clone());
            }
            tools.push(json!({
                "toolId": id,
                "name": name,
                "description": description,
                "risk": if s.read_only.contains(&name) { "read" } else { "high" },
                "granted": f.granted.contains(&id),
                "selected": f.subset.admits(&id),
                "effective": why.is_none(),
                "exclusion": why,
            }));
        }
        groups.push(json!({
            "connectionId": s.id,
            "alias": s.alias,
            "displayName": s.display_name,
            "status": s.status,
            "transport": s.transport(),
            "tools": tools,
        }));
    }
    effective.sort();
    (groups, effective)
}

/// The digest of everything discovery decides: each server's status, discovered tools and their
/// read-only marks, in server id order.
pub(super) fn discovery_digest(servers: &[Server]) -> String {
    let mut sorted: Vec<&Server> = servers.iter().collect();
    sorted.sort_by(|a, b| a.id.cmp(&b.id));
    let mut text = String::from("aicos session mcp discovery v1");
    for s in sorted {
        let mut ro = s.read_only.clone();
        ro.sort();
        let tools: Vec<Value> = s.discovered.iter().map(|(n, d)| json!([n, d])).collect();
        text.push_str(&format!(
            "\n{}\t{}\t{}\t{}\t{}",
            s.id,
            s.alias,
            s.status,
            Value::Array(tools),
            ro.join(",")
        ));
    }
    sha256(&text)
}

/// The digest of a selection: its mode and sorted tools.
pub(super) fn selection_digest(subset: &Subset) -> String {
    let mut t = subset.tools();
    t.sort();
    sha256(&format!(
        "aicos session mcp selection v1\n{}\n{}",
        subset.mode(),
        t.join("\n")
    ))
}

/// What one backend is (or would be) given for the effective set: its state, why, and the
/// content-free configuration (tool ids, connection ids, aliases and credential references).
pub(super) struct Backend {
    pub backend: &'static str,
    pub transport: &'static str,
    pub state: &'static str,
    pub reason: Option<&'static str>,
    pub configuration: Value,
}

fn configuration(servers: &[Server], tools: &[String]) -> Value {
    let used: Vec<Value> = servers
        .iter()
        .filter(|s| tools.iter().any(|t| t.starts_with(&s.prefix())))
        .map(|s| json!({"connectionId":s.id,"alias":s.alias,"credentialRef":s.credential_ref}))
        .collect();
    json!({"tools": tools, "connections": used})
}

/// Per backend: `hosted` applies the effective set (configured by reference); `codex_exec`
/// reports each server's transport it cannot carry as `incompatible`, and never syncs otherwise.
pub(super) fn backends(servers: &[Server], effective: &[String]) -> Vec<Backend> {
    let hosted_tools: Vec<String> = effective
        .iter()
        .filter(|t| {
            servers
                .iter()
                .any(|s| t.starts_with(&s.prefix()) && HOSTED_TRANSPORTS.contains(&s.transport()))
        })
        .cloned()
        .collect();
    let codex_compatible = effective.iter().any(|t| {
        servers
            .iter()
            .any(|s| t.starts_with(&s.prefix()) && CODEX_TRANSPORTS.contains(&s.transport()))
    });
    let (state, reason) = if effective.is_empty() {
        ("skipped", "nothing_selected")
    } else if codex_compatible {
        ("skipped", EXTERNAL_DISABLED)
    } else {
        ("incompatible", "transport_unsupported")
    };
    vec![
        Backend {
            backend: "hosted",
            transport: "streamable_http",
            state: "applied",
            reason: None,
            configuration: configuration(servers, &hosted_tools),
        },
        Backend {
            backend: "codex_exec",
            transport: "stdio",
            state,
            reason: Some(reason),
            configuration: configuration(servers, &[]),
        },
    ]
}

/// The digest of one receipt's configuration, bound to its session, employee and generation.
pub(super) fn config_digest(
    session: &str,
    agent: &str,
    generation: i32,
    backend: &str,
    configuration: &Value,
) -> String {
    sha256(&format!(
        "aicos session mcp config v1\n{session}\n{agent}\n{generation}\n{backend}\n{configuration}"
    ))
}

/// The validated body of a PUT.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Update {
    pub subset: Subset,
    pub agent_version: i64,
    pub policy_version: i64,
    pub discovery_digest: String,
}

fn tool_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("mcp:") else {
        return false;
    };
    let Some((alias, name)) = rest.split_once(':') else {
        return false;
    };
    let mut a = alias.bytes();
    (2..=31).contains(&alias.len())
        && a.next().is_some_and(|b| b.is_ascii_lowercase())
        && a.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}

fn digest_ok(d: &str) -> bool {
    d.len() == 71
        && d.starts_with("sha256:")
        && d[7..]
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn nonneg(obj: &Map<String, Value>, key: &str, path: &str, errors: &mut Vec<Value>) -> i64 {
    match obj.get(key).and_then(Value::as_i64) {
        Some(v) if v >= 0 => v,
        _ => {
            errors.push(issue(
                path,
                "Invalid input: expected a non-negative integer",
            ));
            0
        }
    }
}

pub(super) fn parse(obj: &Map<String, Value>) -> Result<Update, Problem> {
    use crate::resources::input;
    let mut errors = Vec::new();
    let mode = obj.get("mode").and_then(Value::as_str);
    input::choice(
        "mode",
        obj.get("mode"),
        &["inherited", "explicit"],
        &mut errors,
    );
    let mut tools: Vec<String> = Vec::new();
    match obj.get("tools").and_then(Value::as_array) {
        Some(items) => {
            if items.len() > MAX_TOOLS {
                errors.push(issue(
                    "tools",
                    &format!("Too big: expected array to have <={MAX_TOOLS} items"),
                ));
            }
            for (i, item) in items.iter().enumerate() {
                match item.as_str() {
                    Some(s) if tool_id(s) => {
                        if tools.iter().any(|t| t == s) {
                            errors.push(issue(&format!("tools.{i}"), "tools must be distinct"));
                        } else {
                            tools.push(s.to_owned());
                        }
                    }
                    _ => errors.push(issue(
                        &format!("tools.{i}"),
                        "Invalid string: must match pattern /^mcp:[a-z][a-z0-9-]{1,30}:[A-Za-z0-9_.-]{1,64}$/",
                    )),
                }
            }
        }
        None => errors.push(issue(
            "tools",
            &format!(
                "Invalid input: expected array, received {}",
                crate::tenants::type_name(obj.get("tools"))
            ),
        )),
    }
    if mode == Some("inherited") && !tools.is_empty() {
        errors.push(issue(
            "tools",
            "An inherited selection names no tools; choose explicit to narrow",
        ));
    }
    let (mut agent_version, mut policy_version, mut discovery) = (0, 0, String::new());
    match obj.get("basis").and_then(Value::as_object) {
        Some(b) => {
            agent_version = nonneg(b, "agentVersion", "basis.agentVersion", &mut errors);
            policy_version = nonneg(b, "policyVersion", "basis.policyVersion", &mut errors);
            match b.get("discoveryDigest").and_then(Value::as_str) {
                Some(d) if digest_ok(d) => discovery = d.to_owned(),
                _ => errors.push(issue(
                    "basis.discoveryDigest",
                    "Invalid string: must match pattern /^sha256:[0-9a-f]{64}$/",
                )),
            }
            let mut extra = Vec::new();
            input::check_keys(
                b,
                &["agentVersion", "policyVersion", "discoveryDigest"],
                &mut extra,
            );
            for mut e in extra {
                e["path"] = json!("basis");
                errors.push(e);
            }
        }
        None => errors.push(issue(
            "basis",
            &format!(
                "Invalid input: expected object, received {}",
                crate::tenants::type_name(obj.get("basis"))
            ),
        )),
    }
    input::check_keys(obj, &["mode", "tools", "basis"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Update {
        subset: if mode == Some("explicit") {
            Subset::Explicit(tools)
        } else {
            Subset::Inherited
        },
        agent_version,
        policy_version,
        discovery_digest: discovery,
    })
}

/// The session's advisory lock, exclusive: no invocation of the session's runs is between its
/// check and its commit while a selection changes or the configuration ends.
pub(super) async fn lock(tx: &mut Tx, tenant: &str, session: &str) -> Result<(), Problem> {
    sqlx::query(
        "SELECT pg_advisory_xact_lock(public.cowork_session_mcp_lock_key($1::text::uuid,$2::text::uuid))",
    )
    .bind(tenant)
    .bind(session)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// 14c consumes the effective set: a turn composed in a session is reviewed and recorded with
/// the employee's tools narrowed by the session subset (and with no MCP tool once the session's
/// MCP configuration ended). Non-MCP tools are untouched; the invocation check still decides.
pub(crate) async fn narrow(
    tx: &mut Tx,
    session: &str,
    agent: &str,
    tools: Vec<String>,
) -> Result<Vec<String>, Problem> {
    let ended: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM cowork_session_mcp_ends WHERE session_id=$1::text::uuid)",
    )
    .bind(session)
    .fetch_one(&mut **tx)
    .await?;
    let row: Option<(String, Vec<String>)> = sqlx::query_as(
        "SELECT mode,tools FROM cowork_session_mcp_selections
          WHERE session_id=$1::text::uuid AND agent_id=$2::text::uuid",
    )
    .bind(session)
    .bind(agent)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(tools
        .into_iter()
        .filter(|t| {
            !t.starts_with("mcp:")
                || (!ended
                    && match &row {
                        Some((m, sel)) if m == "explicit" => sel.contains(t),
                        _ => true,
                    })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(alias: &str, status: &str, tools: &[&str]) -> Server {
        Server {
            id: format!("00000000-0000-4000-8000-{alias:0>12}"),
            alias: alias.into(),
            display_name: alias.to_uppercase(),
            status: status.into(),
            discovered: tools
                .iter()
                .map(|t| (t.to_string(), String::new()))
                .collect(),
            read_only: vec!["search".into()],
            credential_ref: Some("MCP_OAUTH_ab".into()),
        }
    }
    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn effective_is_the_intersection_and_names_the_first_exclusion() {
        let servers = [
            server("docs", "active", &["search", "fetch", "drop"]),
            server("vault", "failed", &["read"]),
        ];
        let policy = s(&["mcp:docs:search", "mcp:docs:fetch", "mcp:vault:read"]);
        let granted = s(&[
            "mcp:docs:search",
            "mcp:docs:drop",
            "mcp:vault:read",
            "mcp:docs:gone",
        ]);
        let subset = Subset::Explicit(s(&["mcp:docs:search", "mcp:vault:read"]));
        let f = Facts {
            servers: &servers,
            policy: &policy,
            granted: &granted,
            subset: &subset,
            ended: false,
        };
        let (groups, effective) = resolve(&f);
        assert_eq!(effective, s(&["mcp:docs:search"]));
        let why: Vec<(String, Value)> = groups
            .iter()
            .flat_map(|g| g["tools"].as_array().unwrap().clone())
            .map(|t| {
                (
                    t["toolId"].as_str().unwrap().to_owned(),
                    t["exclusion"].clone(),
                )
            })
            .collect();
        assert_eq!(
            why,
            vec![
                ("mcp:docs:search".into(), Value::Null),
                ("mcp:docs:fetch".into(), json!("not_granted")),
                ("mcp:docs:drop".into(), json!("policy_denies")),
                ("mcp:docs:gone".into(), json!("not_discovered")),
                ("mcp:vault:read".into(), json!("connection_inactive")),
            ]
        );
        // Narrowing never widens: the employee-effective set without a subset.
        let inherited = Subset::Inherited;
        let f2 = Facts {
            subset: &inherited,
            ..f
        };
        assert_eq!(resolve(&f2).1, s(&["mcp:docs:search"]));
        let empty = Subset::Explicit(vec![]);
        let f3 = Facts {
            subset: &empty,
            servers: &servers,
            policy: &policy,
            granted: &granted,
            ended: false,
        };
        assert!(resolve(&f3).1.is_empty());
        let f4 = Facts {
            subset: &inherited,
            servers: &servers,
            policy: &policy,
            granted: &granted,
            ended: true,
        };
        let (g4, e4) = resolve(&f4);
        assert!(e4.is_empty());
        assert_eq!(g4[0]["tools"][0]["exclusion"], "session_ended");
    }

    #[test]
    fn digests_are_order_free_and_sensitive_to_what_decides() {
        let a = server("docs", "active", &["search"]);
        let b = server("wiki", "active", &["page"]);
        let d = discovery_digest(&[a.clone(), b.clone()]);
        assert_eq!(d, discovery_digest(&[b.clone(), a.clone()]));
        let mut a2 = a.clone();
        a2.status = "failed".into();
        assert_ne!(d, discovery_digest(&[a2, b.clone()]));
        let mut a3 = a.clone();
        a3.read_only = vec![];
        assert_ne!(d, discovery_digest(&[a3, b]));
        assert_eq!(
            selection_digest(&Subset::Explicit(s(&["mcp:a:x", "mcp:b:y"]))),
            selection_digest(&Subset::Explicit(s(&["mcp:b:y", "mcp:a:x"])))
        );
        assert_ne!(
            selection_digest(&Subset::Explicit(vec![])),
            selection_digest(&Subset::Inherited)
        );
    }

    #[test]
    fn backends_apply_hosted_and_never_sync_the_harness() {
        let servers = [server("docs", "active", &["search"])];
        let b = backends(&servers, &s(&["mcp:docs:search"]));
        assert_eq!(b[0].backend, "hosted");
        assert_eq!(b[0].state, "applied");
        assert_eq!(b[0].configuration["tools"], json!(["mcp:docs:search"]));
        assert_eq!(
            b[0].configuration["connections"][0]["credentialRef"],
            "MCP_OAUTH_ab"
        );
        assert_eq!(
            (b[1].state, b[1].reason),
            ("incompatible", Some("transport_unsupported"))
        );
        assert_eq!(b[1].configuration["tools"], json!([]));
        let none = backends(&servers, &[]);
        assert_eq!(
            (none[1].state, none[1].reason),
            ("skipped", Some("nothing_selected"))
        );
        assert_eq!(none[0].configuration["tools"], json!([]));
    }

    #[test]
    fn updates_are_strict() {
        let d = format!("sha256:{}", "a".repeat(64));
        let basis = json!({"agentVersion":1,"policyVersion":2,"discoveryDigest":d});
        let ok = json!({"mode":"explicit","tools":["mcp:docs:search"],"basis":basis});
        let Ok(u) = parse(ok.as_object().unwrap()) else {
            panic!("valid update refused")
        };
        assert_eq!(u.subset, Subset::Explicit(s(&["mcp:docs:search"])));
        assert_eq!((u.agent_version, u.policy_version), (1, 2));
        let empty = json!({"mode":"explicit","tools":[],"basis":basis});
        assert!(matches!(
            parse(empty.as_object().unwrap()),
            Ok(Update { subset: Subset::Explicit(ref t), .. }) if t.is_empty()
        ));
        for bad in [
            json!({"mode":"inherited","tools":["mcp:docs:search"],"basis":basis}),
            json!({"mode":"open","tools":[],"basis":basis}),
            json!({"mode":"explicit","tools":["task_details"],"basis":basis}),
            json!({"mode":"explicit","tools":["mcp:Docs:search"],"basis":basis}),
            json!({"mode":"explicit","tools":["mcp:docs:a","mcp:docs:a"],"basis":basis}),
            json!({"mode":"explicit","tools":[],"basis":{"agentVersion":1,"policyVersion":2}}),
            json!({"mode":"explicit","tools":[],"basis":basis,"tenantId":"x"}),
            json!({"mode":"explicit","basis":basis}),
            json!({"mode":"explicit","tools":vec!["mcp:docs:x"; 31],"basis":basis}),
        ] {
            assert!(parse(bad.as_object().unwrap()).is_err(), "{bad}");
        }
    }
}
