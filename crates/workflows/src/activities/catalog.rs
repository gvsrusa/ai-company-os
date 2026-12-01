use super::{Tx, workspace::s};
use serde_json::{Value, json};
use std::sync::LazyLock;
use temporalio_sdk::activities::ActivityError;
static SPECS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../contracts/tools.json"))
        .expect("valid built-in tool catalog")
});
pub(super) fn builtins() -> &'static Value {
    &SPECS["builtin"]
}
pub(super) fn grant(name: &str) -> &str {
    match name {
        "workspace_edit" | "workspace_delete" => "workspace_write",
        "workspace_search" | "workspace_children" => "workspace_read",
        _ => name,
    }
}

fn integration_id(id: &str) -> Option<(&str, &str, Option<&str>)> {
    let mut parts = id.split(':');
    let kind = parts.next()?;
    let alias = parts.next()?;
    let tool = parts.next();
    if !(2..=31).contains(&alias.len())
        || !alias.as_bytes()[0].is_ascii_lowercase()
        || !alias
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        || parts.next().is_some()
    {
        return None;
    }
    match (kind, tool) {
        ("http", None) => Some((kind, alias, None)),
        ("mcp", Some(t))
            if !t.is_empty()
                && t.len() <= 64
                && t.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c)) =>
        {
            Some((kind, alias, tool))
        }
        _ => None,
    }
}
pub(super) fn model_name(id: &str) -> String {
    if integration_id(id).is_none() {
        return id.into();
    }
    id.replace(':', "__")
        .replace('.', "-dot-")
        .chars()
        .take(64)
        .collect()
}
pub(super) async fn integration(
    tx: &mut Tx,
    company: &str,
    id: &str,
) -> Result<Option<Value>, ActivityError> {
    let Some((kind, alias, tool)) = integration_id(id) else {
        return Ok(None);
    };
    let Some(c)=sqlx::query_scalar::<_,Value>("SELECT to_jsonb(c) FROM connections c WHERE company_id=$1::text::uuid AND alias=$2 AND provider=$3")
        .bind(company).bind(alias).bind(kind).fetch_optional(&mut **tx).await?else{return Ok(None)};
    let name = model_name(id);
    let display = s(&c, "display_name");
    let spec = if let Some(tool) = tool {
        let Some(t) = c["discovered_tools"]
            .as_array()
            .and_then(|a| a.iter().find(|v| v["name"] == tool))
        else {
            return Ok(None);
        };
        let read = c["read_only_tools"]
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v == tool));
        let description = t["description"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(tool);
        let mut spec = json!({"name":name,"description":format!("{description} (MCP tool {tool} on \"{display}\").{}",if read{""}else{" This call is NOT performed now: it records an approval request that people decide and execute."}),"risk":if read{"read"}else{"high"},"parameters":if t["inputSchema"]["type"]=="object"{t["inputSchema"].clone()}else{json!({"type":"object","properties":{}})}});
        if !read {
            spec["approvalAction"] = json!("mcp.call");
        }
        spec
    } else {
        let cfg = &c["config"];
        let paths = cfg["allowedPaths"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(", ");
        json!({"name":name,"risk":"high","approvalAction":"http.write","description":format!("Call the \"{display}\" REST API at {}. Allowed paths (`*` one segment, `**` the rest): {paths}. GET returns the response (up to 256 KB). POST, PUT, PATCH and DELETE are NOT performed: they record an approval request that people decide and execute; give a reason.",s(cfg,"baseUrl")),
        "parameters":{"type":"object","properties":{"method":{"type":"string","enum":["GET","POST","PUT","PATCH","DELETE"]},"path":{"type":"string","description":"Path below the base URL, e.g. /v1/orders/42"},"query":{"type":"object","description":"Query parameters (string values)","additionalProperties":{"type":"string"}},"body":{"description":"JSON body for POST, PUT or PATCH"},"reason":{"type":"string","description":"Why this write is needed (writes only)"}},"required":["method","path"]}})
    };
    let mut entry = json!({"id":id,"connection":c,"spec":spec});
    if let Some(t) = tool {
        entry["tool"] = json!(t);
    }
    Ok(Some(entry))
}

pub(super) async fn offered(
    tx: &mut Tx,
    company: &str,
    grants: &[String],
    offers: &Value,
) -> Result<(Vec<Value>, Vec<String>), ActivityError> {
    let has = |field: &str, v: &str| {
        offers[field]
            .as_array()
            .is_some_and(|a| a.iter().any(|x| x == v))
    };
    let mut specs = vec![];
    let mut names = vec![];
    for g in grants {
        let mut provided = vec![];
        let spec = match g.as_str() {
            "workspace_read" if has("offeredFeatures", "read_revision") => {
                SPECS["readRevision"].clone()
            }
            "workspace_write" if has("offeredFeatures", "write_precondition") => {
                SPECS["writeGuard"].clone()
            }
            _ if !builtins()[g].is_null() => builtins()[g].clone(),
            _ => integration(tx, company, g)
                .await?
                .map(|i| i["spec"].clone())
                .unwrap_or_default(),
        };
        names.push(model_name(g));
        if !spec.is_null() {
            provided.push(spec);
        }
        let extra: &[(&str, &str)] = match g.as_str() {
            "workspace_write" => &[("workspace_edit", "edit"), ("workspace_delete", "delete")],
            "workspace_read" => &[
                ("workspace_search", "search"),
                ("workspace_children", "children"),
            ],
            _ => &[],
        };
        for (id, field) in extra {
            if has("offeredTools", id) {
                provided.push(SPECS[field].clone());
                names.push((*id).to_owned());
            }
        }
        specs.extend(provided.iter().map(|v|json!({"name":v["name"],"description":v["description"],"parameters":v["parameters"]})));
    }
    Ok((specs, names))
}
