//! Cowork 07b: one employee's grant to one MCP server (BATCH2.md §07b).
//!
//! `GET /v1/agents/{agent_id}/mcp-grants/{connection_id}` explains, tool by tool, what the employee
//! requests on that server, what the server's last discovery offered, what the company execution
//! policy permits and what a fresh run would actually be given (the same rule as the readiness
//! preview: requested ∧ policy-permitted ∧ discovered on an active connection). `PUT` replaces only
//! that server's `mcp:<alias>:<tool>` names in `agents.allowed_tools`, after checking the employee
//! version (`If-Match`), the policy version and the discovery digest the person reviewed. Every
//! other grant, including stale grants to another server, is kept as it is. No schema of its own:
//! the versioned employee row and its change record are the history.
use super::*;
use crate::resources::runtime_config::policy as company_policy;
use axum::http::StatusCode;
use sqlx::Row;

/// The employee bound of `agents.allowed_tools` (`AgentCreate.allowedTools.max(30)`).
const MAX_TOOLS: usize = 30;

/// What the grant view knows about one server, read in the caller's transaction.
#[derive(Debug, Clone)]
pub(super) struct Server {
    pub alias: String,
    pub active: bool,
    /// Discovered tools in server order: name and description.
    pub discovered: Vec<(String, String)>,
    pub read_only: Vec<String>,
}

fn prefix(alias: &str) -> String {
    format!("mcp:{alias}:")
}

/// The local tool names the employee requests on this server, in grant order.
pub(super) fn requested(agent: &[String], alias: &str) -> Vec<String> {
    let p = prefix(alias);
    agent
        .iter()
        .filter_map(|t| t.strip_prefix(&p))
        .map(str::to_owned)
        .collect()
}

/// One row per tool: every discovered tool, then requested names the server no longer offers.
pub(super) fn tools(agent: &[String], policy: &[String], server: &Server) -> Vec<Value> {
    let asked = requested(agent, &server.alias);
    let mut rows = Vec::new();
    let mut names: Vec<(&str, Option<&str>)> = server
        .discovered
        .iter()
        .map(|(n, d)| (n.as_str(), Some(d.as_str())))
        .collect();
    for a in &asked {
        if !names.iter().any(|(n, _)| n == a) {
            names.push((a.as_str(), None));
        }
    }
    for (name, description) in names {
        let id = format!("{}{name}", prefix(&server.alias));
        let is_requested = asked.iter().any(|a| a == name);
        let discovered = description.is_some();
        let permitted = policy.iter().any(|p| p == &id);
        let effective = is_requested && discovered && server.active && permitted;
        let read_only = server.read_only.iter().any(|r| r == name);
        let reason = if !discovered {
            "not_discovered"
        } else if !server.active {
            "connection_inactive"
        } else if !permitted {
            "policy_denies"
        } else if !is_requested {
            "not_requested"
        } else {
            "effective"
        };
        rows.push(json!({
            "name": name,
            "toolId": id,
            "description": description,
            "requested": is_requested,
            "discovered": discovered,
            "policyPermitted": permitted,
            "effective": effective,
            "risk": if read_only { "read" } else { "high" },
            "approvalRequired": !read_only,
            "reason": reason,
        }));
    }
    rows
}

/// The validated body of a PUT: local tool names and the basis the person reviewed.
#[derive(Debug, PartialEq)]
pub(super) struct Update {
    pub tools: Vec<String>,
    pub policy_version: i64,
    pub discovery_digest: String,
}

fn local_name(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}

pub(super) fn parse(obj: &Map<String, Value>) -> Result<Update, Problem> {
    let mut errors = Vec::new();
    let mut tools = Vec::new();
    match obj.get("tools").and_then(Value::as_array) {
        Some(items) => {
            for (i, item) in items.iter().enumerate() {
                let path = format!("tools.{i}");
                match item.as_str() {
                    Some(s) if local_name(s) => {
                        if tools.iter().any(|t| t == s) {
                            errors.push(issue(&path, "tools must be distinct"));
                        } else {
                            tools.push(s.to_owned());
                        }
                    }
                    Some(_) => errors.push(issue(
                        &path,
                        "Invalid string: must match pattern /^[A-Za-z0-9_.-]{1,64}$/",
                    )),
                    None => errors.push(issue(
                        &path,
                        &format!(
                            "Invalid input: expected string, received {}",
                            type_name(Some(item))
                        ),
                    )),
                }
            }
            if items.len() > MAX_TOOLS {
                errors.push(issue(
                    "tools",
                    &format!("Too big: expected array to have <={MAX_TOOLS} items"),
                ));
            }
        }
        None => errors.push(issue(
            "tools",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(obj.get("tools"))
            ),
        )),
    }
    let mut policy_version = 0;
    let mut discovery_digest = String::new();
    match obj.get("basis").and_then(Value::as_object) {
        Some(basis) => {
            match basis.get("policyVersion").and_then(Value::as_i64) {
                Some(v) if v >= 0 => policy_version = v,
                _ => errors.push(issue(
                    "basis.policyVersion",
                    "Invalid input: expected a non-negative integer",
                )),
            }
            match basis.get("discoveryDigest").and_then(Value::as_str) {
                Some(d)
                    if d.len() == 71
                        && d.starts_with("sha256:")
                        && d[7..]
                            .bytes()
                            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) =>
                {
                    discovery_digest = d.to_owned()
                }
                _ => errors.push(issue(
                    "basis.discoveryDigest",
                    "Invalid string: must match pattern /^sha256:[0-9a-f]{64}$/",
                )),
            }
            let extra: Vec<_> = basis
                .keys()
                .filter(|k| !["policyVersion", "discoveryDigest"].contains(&k.as_str()))
                .map(|k| json!(k).to_string())
                .collect();
            if !extra.is_empty() {
                errors.push(issue(
                    "basis",
                    &format!("Unrecognized key(s): {}", extra.join(", ")),
                ));
            }
        }
        None => errors.push(issue(
            "basis",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(obj.get("basis"))
            ),
        )),
    }
    input::check_keys(obj, &["tools", "basis"], &mut errors);
    if errors.is_empty() {
        Ok(Update {
            tools,
            policy_version,
            discovery_digest,
        })
    } else {
        Err(input::invalid(errors))
    }
}

/// The employee's new `allowed_tools`: every grant that is not on this server, in its place, then
/// this server's selection. Additions must be discovered on an active connection; a grant the
/// employee already holds may be kept or removed even when the server no longer offers it.
pub(super) fn replace(
    agent: &[String],
    server: &Server,
    wanted: &[String],
) -> Result<Vec<String>, Vec<Value>> {
    let p = prefix(&server.alias);
    let held = requested(agent, &server.alias);
    let mut errors = Vec::new();
    for (i, name) in wanted.iter().enumerate() {
        if held.contains(name) {
            continue;
        }
        if !server.discovered.iter().any(|(n, _)| n == name) {
            errors.push(issue(
                &format!("tools.{i}"),
                &format!("{name} was not discovered on this server"),
            ));
        } else if !server.active {
            errors.push(issue(
                &format!("tools.{i}"),
                &format!("{name} cannot be added: the connection is not active"),
            ));
        }
    }
    let mut next: Vec<String> = agent
        .iter()
        .filter(|t| !t.starts_with(&p))
        .cloned()
        .collect();
    next.extend(wanted.iter().map(|n| format!("{p}{n}")));
    if next.len() > MAX_TOOLS {
        errors.push(issue(
            "tools",
            &format!(
                "An AI employee can hold at most {MAX_TOOLS} tools in total; this selection would give {} {}.",
                next.len(),
                "(including built-in tools and other servers)"
            ),
        ));
    }
    if errors.is_empty() {
        Ok(next)
    } else {
        Err(errors)
    }
}

/// The digest changes whenever the server's status, its discovered tools (names, descriptions,
/// schemas) or their read-only marks change: what decides which tools can be added, at which risk.
macro_rules! connection_sql {
    ($lock:literal) => {
        concat!(
            "SELECT c.id::text,c.provider,c.alias,c.display_name,c.status,c.version,c.discovered_tools::text AS tools,
                c.read_only_tools,c.last_error,
                to_char(c.last_verified_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS verified,
                'sha256:'||encode(sha256(convert_to(c.status||E'\\n'||c.discovered_tools::text||E'\\n'||
                  array_to_string(ARRAY(SELECT x FROM unnest(c.read_only_tools) x ORDER BY x),','),'UTF8')),'hex') AS digest
           FROM connections c WHERE c.id=$1::text::uuid AND c.company_id=$2::text::uuid",
            $lock
        )
    };
}

struct Loaded {
    agent: Value,
    agent_tools: Vec<String>,
    company: String,
    connection: Value,
    server: Server,
    digest: String,
}

async fn load(tx: &mut Tx, agent: &str, connection: &str, lock: bool) -> Result<Loaded, Problem> {
    let a = sqlx::query(if lock {
        "SELECT id::text,company_id::text AS company,name,role_title,status,version,allowed_tools FROM agents WHERE id=$1::text::uuid FOR UPDATE"
    } else {
        "SELECT id::text,company_id::text AS company,name,role_title,status,version,allowed_tools FROM agents WHERE id=$1::text::uuid"
    })
    .bind(agent)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    let company: String = a.try_get("company")?;
    // The connection must belong to the employee's company; anything else is not found here.
    let c = sqlx::query(if lock {
        connection_sql!(" FOR SHARE")
    } else {
        connection_sql!("")
    })
    .bind(connection)
    .bind(&company)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    if c.try_get::<&str, _>("provider")? != "mcp" {
        return Err(Problem::ResourceConflict(
            "Only MCP connections have per-tool employee grants.",
        ));
    }
    let discovered: Vec<Value> =
        serde_json::from_str(c.try_get("tools")?).map_err(|_| Problem::Internal)?;
    let discovered = discovered
        .iter()
        .filter_map(|t| {
            Some((
                t["name"].as_str()?.to_owned(),
                t["description"].as_str().unwrap_or("").to_owned(),
            ))
        })
        .collect();
    let status: String = c.try_get("status")?;
    let verified: Option<String> = c.try_get("verified")?;
    let discovery = match (status.as_str(), verified.is_some()) {
        ("revoked", _) => "revoked",
        ("active", _) => "discovered",
        ("failed", _) => "failed",
        (_, true) => "pending",
        _ => "never_verified",
    };
    let alias: String = c
        .try_get::<Option<String>, _>("alias")?
        .ok_or(Problem::Internal)?;
    Ok(Loaded {
        agent: json!({
            "id": a.try_get::<&str, _>("id")?,
            "name": a.try_get::<&str, _>("name")?,
            "roleTitle": a.try_get::<&str, _>("role_title")?,
            "status": a.try_get::<&str, _>("status")?,
            "version": a.try_get::<i32, _>("version")?,
        }),
        agent_tools: a.try_get("allowed_tools")?,
        company,
        connection: json!({
            "id": c.try_get::<&str, _>("id")?,
            "alias": alias,
            "displayName": c.try_get::<&str, _>("display_name")?,
            "status": status,
            "discovery": discovery,
            "version": c.try_get::<i32, _>("version")?,
            "lastVerifiedAt": verified,
            "lastError": c.try_get::<Option<&str>, _>("last_error")?,
        }),
        server: Server {
            alias,
            active: status == "active",
            discovered,
            read_only: c.try_get("read_only_tools")?,
        },
        digest: c.try_get("digest")?,
    })
}

async fn view(tx: &mut Tx, l: &Loaded, role: &str) -> Result<Value, Problem> {
    let policy = company_policy(tx, &l.company).await?;
    let policy_tools: Vec<String> = policy["allowedTools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    let others = l
        .agent_tools
        .iter()
        .filter(|t| !t.starts_with(&prefix(&l.server.alias)))
        .count();
    let observed: String = sqlx::query_scalar(
        "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .fetch_one(&mut **tx)
    .await?;
    Ok(json!({
        "companyId": l.company,
        "agent": l.agent,
        "connection": l.connection,
        "policy": {"version": policy["version"], "isDefault": policy["isDefault"]},
        "basis": {
            "agentVersion": l.agent["version"],
            "policyVersion": policy["version"],
            "connectionVersion": l.connection["version"],
            "discoveryDigest": l.digest,
            "lastVerifiedAt": l.connection["lastVerifiedAt"],
        },
        "tools": tools(&l.agent_tools, &policy_tools, &l.server),
        "otherGrantCount": others,
        "maxTools": MAX_TOOLS,
        "canEdit": aicos_authz::can(role, "agent.manage"),
        "observedAt": observed,
        "version": l.agent["version"],
    }))
}

pub(in crate::resources::runtime_config) async fn show(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((agent, connection)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        if !aicos_authz::can(&ctx.role, "catalog.read") {
            return Err(Problem::Forbidden);
        }
        let agent = uuid_param("agentId", &agent)?;
        let connection = uuid_param("connectionId", &connection)?;
        let loaded = load(&mut ctx.tx, &agent, &connection, false).await?;
        let body = view(&mut ctx.tx, &loaded, &ctx.role).await?;
        ctx.tx.commit().await?;
        write::response(StatusCode::OK, body)
    }
    .await
    .unwrap_or_else(|e: Problem| e.response(&id))
}

pub(in crate::resources::runtime_config) async fn save(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((agent, connection)): Path<(String, String)>,
    req: Request,
) -> Response {
    put(&app, &id, &agent, &connection, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

/// Locks the company's execution policy as the basis of this edit. With no policy yet (version 0),
/// the company row is locked so a concurrent first policy (its foreign key needs a key-share lock
/// on that row) waits until this edit commits.
async fn lock_policy(tx: &mut Tx, company: &str) -> Result<(), Problem> {
    let row: Option<i32> = sqlx::query_scalar(
        "SELECT version FROM execution_policies WHERE company_id=$1::text::uuid FOR SHARE",
    )
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?;
    if row.is_none() {
        sqlx::query("SELECT 1 FROM companies WHERE id=$1::text::uuid FOR UPDATE")
            .bind(company)
            .execute(&mut **tx)
            .await?;
        // A policy committed before the lock was granted is visible now; hold it too.
        sqlx::query(
            "SELECT version FROM execution_policies WHERE company_id=$1::text::uuid FOR SHARE",
        )
        .bind(company)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

async fn put(
    app: &App,
    id: &RequestId,
    agent: &str,
    connection: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "agent.manage").await?;
    let agent = uuid_param("agentId", agent)?;
    let connection = uuid_param("connectionId", connection)?;
    let expected = write::expected(req.headers())?;
    let update = parse(input::object(&req)?)?;
    let loaded = load(&mut ctx.tx, &agent, &connection, true).await?;
    lock_policy(&mut ctx.tx, &loaded.company).await?;
    let version = loaded.agent["version"].as_i64().ok_or(Problem::Internal)?;
    if version != expected {
        return Err(Problem::PreconditionFailed(
            "The employee changed since you reviewed this grant. Reload and review the changes again.",
            Some(version as i32),
        ));
    }
    if loaded.agent["status"] == "retired" {
        return Err(Problem::LifecycleConflict(format!(
            "Agent {} is retired; a retired agent cannot be changed.",
            loaded.agent["name"].as_str().unwrap_or("")
        )));
    }
    let policy = company_policy(&mut ctx.tx, &loaded.company).await?;
    if policy["version"].as_i64() != Some(update.policy_version) {
        return Err(Problem::PreconditionFailed(
            "The company execution policy changed since you reviewed this grant. Reload and review the changes again.",
            None,
        ));
    }
    if loaded.digest != update.discovery_digest {
        return Err(Problem::PreconditionFailed(
            "The server's discovered tools or their risk changed since you reviewed this grant. Reload and review the changes again.",
            None,
        ));
    }
    let next = replace(&loaded.agent_tools, &loaded.server, &update.tools).map_err(|errors| {
        Problem::InvalidInput(
            "The grant cannot be saved as selected.",
            Value::Array(errors),
        )
    })?;
    let before = requested(&loaded.agent_tools, &loaded.server.alias);
    if next == loaded.agent_tools {
        let body = view(&mut ctx.tx, &loaded, &ctx.role).await?;
        ctx.tx.commit().await?;
        return write::response(StatusCode::OK, body);
    }
    sqlx::query(include_str!("../agents/update.sql"))
        .bind(&agent)
        .bind(json!({"allowedTools": next}).to_string())
        .execute(&mut *ctx.tx)
        .await?;
    let added: Vec<_> = update
        .tools
        .iter()
        .filter(|t| !before.contains(t))
        .collect();
    let removed: Vec<_> = before
        .iter()
        .filter(|t| !update.tools.contains(t))
        .collect();
    let to_version: i32 = sqlx::query_scalar("SELECT version FROM agents WHERE id=$1::text::uuid")
        .bind(&agent)
        .fetch_one(&mut *ctx.tx)
        .await?;
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &agent,
        kind: "agent",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "agent.updated",
        "AgentUpdated",
        json!({
            "allowedTools": next,
            "changed": ["allowed_tools"],
            "fromVersion": expected,
            "toVersion": to_version,
            "mcpGrant": {
                "connectionId": connection,
                "alias": loaded.server.alias,
                "added": added,
                "removed": removed,
                "policyVersion": update.policy_version,
                "discoveryDigest": update.discovery_digest,
            },
        }),
        json!({"companyId": loaded.company, "agentId": agent, "version": to_version}),
    )
    .await?;
    let fresh = load(&mut ctx.tx, &agent, &connection, false).await?;
    let body = view(&mut ctx.tx, &fresh, &ctx.role).await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::OK, body)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(active: bool) -> Server {
        Server {
            alias: "docs".into(),
            active,
            discovered: vec![
                ("search".into(), "Search".into()),
                ("create_ticket".into(), "Create".into()),
            ],
            read_only: vec!["search".into()],
        }
    }
    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn requested_ignores_other_servers_and_prefix_lookalikes() {
        let agent = v(&[
            "task_details",
            "mcp:docs:search",
            "mcp:docsx:search",
            "mcp:doc:x",
        ]);
        assert_eq!(requested(&agent, "docs"), v(&["search"]));
    }

    #[test]
    fn effective_needs_request_policy_discovery_and_active_connection() {
        let agent = v(&["mcp:docs:search", "mcp:docs:create_ticket", "mcp:docs:gone"]);
        let policy = v(&["mcp:docs:search", "mcp:docs:gone"]);
        let rows = tools(&agent, &policy, &server(true));
        let by = |n: &str| rows.iter().find(|r| r["name"] == n).unwrap().clone();
        assert_eq!(by("search")["effective"], true);
        assert_eq!(by("search")["risk"], "read");
        assert_eq!(by("search")["approvalRequired"], false);
        assert_eq!(by("create_ticket")["effective"], false);
        assert_eq!(by("create_ticket")["reason"], "policy_denies");
        assert_eq!(by("create_ticket")["approvalRequired"], true);
        assert_eq!(by("gone")["discovered"], false);
        assert_eq!(by("gone")["reason"], "not_discovered");
        assert_eq!(rows.len(), 3);
        let inactive = tools(&agent, &policy, &server(false));
        assert!(inactive.iter().all(|r| r["effective"] == false));
        assert_eq!(inactive[0]["reason"], "connection_inactive");
        let none = tools(&[], &policy, &server(true));
        assert_eq!(none[0]["reason"], "not_requested");
    }

    #[test]
    fn replace_keeps_every_other_grant_and_allows_removing_stale_names() {
        let agent = v(&[
            "task_details",
            "mcp:docs:gone",
            "mcp:other:search",
            "http:orders",
        ]);
        let next = replace(&agent, &server(true), &v(&["search"])).unwrap();
        assert_eq!(
            next,
            v(&[
                "task_details",
                "mcp:other:search",
                "http:orders",
                "mcp:docs:search"
            ])
        );
        // A held, undiscovered name may be kept; it may not be added fresh.
        assert!(replace(&agent, &server(false), &v(&["gone"])).is_ok());
        let fresh = replace(&v(&[]), &server(true), &v(&["gone"])).unwrap_err();
        assert_eq!(fresh[0]["path"], "tools.0");
        // Additions need an active connection.
        assert!(replace(&v(&[]), &server(false), &v(&["search"])).is_err());
    }

    #[test]
    fn replace_enforces_the_thirty_tool_bound() {
        let agent: Vec<String> = (0..29).map(|i| format!("mcp:other:t{i}")).collect();
        assert!(replace(&agent, &server(true), &v(&["search"])).is_ok());
        let err = replace(&agent, &server(true), &v(&["search", "create_ticket"])).unwrap_err();
        assert_eq!(err[0]["path"], "tools");
    }

    #[test]
    fn parse_is_strict() {
        let ok = json!({"tools":["search"],"basis":{"policyVersion":0,"discoveryDigest":format!("sha256:{}", "a".repeat(64))}});
        assert_eq!(
            parse(ok.as_object().unwrap()).ok().unwrap().tools,
            v(&["search"])
        );
        for bad in [
            json!({"tools":["mcp:docs:search"],"basis":{"policyVersion":0,"discoveryDigest":format!("sha256:{}", "a".repeat(64))}}),
            json!({"tools":["a","a"],"basis":{"policyVersion":0,"discoveryDigest":format!("sha256:{}", "a".repeat(64))}}),
            json!({"tools":[],"basis":{"policyVersion":-1,"discoveryDigest":"x"}}),
            json!({"tools":[],"basis":{"policyVersion":0,"discoveryDigest":format!("sha256:{}", "a".repeat(64)),"alias":"x"}}),
            json!({"tools":[],"alias":"docs","basis":{"policyVersion":0,"discoveryDigest":format!("sha256:{}", "a".repeat(64))}}),
        ] {
            assert!(parse(bad.as_object().unwrap()).is_err(), "{bad}");
        }
    }
}
