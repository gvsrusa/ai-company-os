use super::*;
pub(super) mod mcp_grant;
use regex::Regex;
use serde_json::Map;
use std::{collections::HashSet, sync::LazyLock};

static INTEGRATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:http:[a-z][a-z0-9-]{1,30}|mcp:[a-z][a-z0-9-]{1,30}:[A-Za-z0-9_.-]{1,64})$")
        .unwrap()
});

pub(super) fn route(value: Option<&Value>, field: &str, errors: &mut Vec<Value>) -> Option<String> {
    let text = integration_input::string(field, value, errors)?;
    if !blueprints::ROUTE.is_match(text) {
        errors.push(issue(
            field,
            "must look like provider:model, e.g. ollama:qwen3:4b",
        ));
    }
    Some(text.into())
}

pub(super) fn names(obj: &Map<String, Value>, field: &str, errors: &mut Vec<Value>) -> Vec<String> {
    let Some(array) = obj.get(field).and_then(Value::as_array) else {
        errors.push(issue(
            field,
            &format!(
                "Invalid input: expected array, received {}",
                type_name(obj.get(field))
            ),
        ));
        return Vec::new();
    };
    let tools = field == "allowedTools";
    let max = if tools {
        30
    } else if field == "modelRoutes" {
        5
    } else {
        10
    };
    let mut result = Vec::new();
    for (i, value) in array.iter().enumerate() {
        let path = format!("{field}.{i}");
        if tools {
            let Some(s) = value.as_str() else {
                errors.push(issue(&path, "Invalid input"));
                continue;
            };
            if s.chars().count() > 100 {
                errors.push(issue(
                    &path,
                    "Too big: expected string to have <=100 characters",
                ));
            }
            if !blueprints::BUILTIN.contains(&s) && !INTEGRATION.is_match(s) {
                errors.push(issue(
                    &path,
                    "must be a built-in tool, http:<alias> or mcp:<alias>:<tool>",
                ));
            }
            result.push(s.to_owned());
        } else if let Some(s) = route(Some(value), &path, errors) {
            result.push(s);
        }
    }
    if !tools && array.is_empty() {
        errors.push(issue(field, "Too small: expected array to have >=1 items"));
    }
    if array.len() > max {
        errors.push(issue(
            field,
            &format!("Too big: expected array to have <={max} items"),
        ));
    }
    if field == "modelRoutes"
        && array.len() <= max
        && result.len() == array.len()
        && result.iter().collect::<HashSet<_>>().len() != result.len()
    {
        errors.push(issue(field, "routes must be distinct"));
    }
    result
}

pub(super) async fn available(tx: &mut Tx, company: &str, tools: &[String]) -> Result<(), Problem> {
    let wanted: Vec<_> = tools.iter().filter(|s| s.contains(':')).collect();
    if wanted.is_empty() {
        return Ok(());
    }
    let known: HashSet<_> = active_tools(tx, company).await?.into_iter().collect();
    let errors: Vec<_> = wanted
        .into_iter()
        .filter(|s| !known.contains(*s))
        .map(|s| issue("allowedTools", &format!("{s} is not available")))
        .collect();
    if errors.is_empty() {
        Ok(())
    } else {
        Err(Problem::InvalidInput(
            "Integration tools must name an active connection of this company (MCP tools: discovered on verify).",
            Value::Array(errors),
        ))
    }
}

pub(in crate::resources) async fn active_tools(
    tx: &mut Tx,
    company: &str,
) -> Result<Vec<String>, Problem> {
    Ok(sqlx::query_scalar("SELECT 'http:'||alias FROM connections WHERE company_id=$1::text::uuid AND status='active' AND provider='http'
        UNION ALL SELECT 'mcp:'||alias||':'||(tool->>'name') FROM connections CROSS JOIN LATERAL jsonb_array_elements(discovered_tools) tool WHERE company_id=$1::text::uuid AND status='active' AND provider='mcp'")
        .bind(company).fetch_all(&mut **tx).await?)
}
