use super::*;
use aicos_integrations::rest::{Call, ScopeError};

fn string<'a>(
    v: Option<&'a Value>,
    field: &str,
    min: usize,
    max: usize,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    let text = integration_input::string(field, v, errors)?;
    let len = text.encode_utf16().count();
    if len < min {
        errors.push(issue(
            field,
            &format!("Too small: expected string to have >={min} characters"),
        ));
    }
    if len > max {
        errors.push(issue(
            field,
            &format!("Too big: expected string to have <={max} characters"),
        ));
    }
    Some(text)
}
fn record<'a>(
    v: &'a Value,
    field: &str,
    errors: &mut Vec<Value>,
) -> Option<&'a Map<String, Value>> {
    if !v.is_object() {
        errors.push(issue(
            field,
            &format!(
                "Invalid input: expected record, received {}",
                type_name(Some(v))
            ),
        ));
    }
    v.as_object()
}
pub(super) async fn target(
    ctx: &mut TenantScope,
    company: &str,
    action: &str,
    raw: &Map<String, Value>,
) -> Result<Value, Problem> {
    let mut errors = vec![];
    let id = integration_input::uuid("connectionId", raw.get("connectionId"), &mut errors);
    let mut fields = Value::Object(raw.clone());
    let mut query = vec![];
    let provider = match action {
        "http.write" => {
            input::choice(
                "method",
                raw.get("method"),
                &["POST", "PUT", "PATCH", "DELETE"],
                &mut errors,
            );
            string(raw.get("path"), "path", 1, 500, &mut errors);
            if let Some(v) = raw.get("query")
                && let Some(values) = record(v, "query", &mut errors)
            {
                for (key, value) in values {
                    if let Some(s) =
                        string(Some(value), &format!("query.{key}"), 0, 500, &mut errors)
                    {
                        query.push((key.clone(), s.to_owned()));
                    }
                }
                query.sort_by_key(|(k, _)| aicos_js_json::stringify::array_index(k));
            }
            input::check_keys(
                raw,
                &["connectionId", "method", "path", "query", "body"],
                &mut errors,
            );
            "http"
        }
        "mcp.call" => {
            string(raw.get("tool"), "tool", 1, 64, &mut errors);
            if let Some(v) = raw.get("arguments") {
                record(v, "arguments", &mut errors);
            } else {
                fields["arguments"] = json!({});
            }
            input::check_keys(raw, &["connectionId", "tool", "arguments"], &mut errors);
            "mcp"
        }
        "data.export" => {
            fields["query"] = json!(input::text(raw.get("query"), "query", 1, 2000, &mut errors));
            input::check_keys(raw, &["connectionId", "query"], &mut errors);
            "postgres"
        }
        _ => return Err(Problem::Internal),
    };
    target_errors(errors)?;
    if provider == "postgres" {
        let sql = fields["query"].as_str().ok_or(Problem::Internal)?;
        if let Err(aicos_integrations::Failure::Refused(why)) = aicos_integrations::validate(sql) {
            return Err(Problem::ValidationDetail(
                format!("The export query is not allowed: {why}."),
                json!([issue("target.query", &why)]),
            ));
        }
        fields["queryDigest"] = json!(aicos_workspace::revision(sql.as_bytes()));
    }
    let c=sqlx::query("SELECT id::text,provider,status,alias,config::text,discovered_tools::text FROM connections WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
        .bind(id).bind(company).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    if c.try_get::<&str, _>("provider")? != provider {
        return Err(Problem::LifecycleConflict(format!(
            "This is not a{} {provider} connection.",
            if provider == "http" { "n" } else { "" }
        )));
    }
    let status: &str = c.try_get("status")?;
    if status != "active" {
        return Err(Problem::LifecycleConflict(format!(
            "The connection is {status}; verify an active connection first."
        )));
    }
    fields["connectionId"] = json!(c.try_get::<&str, _>("id")?);
    fields["alias"] = json!(c.try_get::<Option<&str>, _>("alias")?.unwrap_or("null"));
    if provider == "mcp" {
        let tools: Vec<Value> =
            serde_json::from_str(c.try_get("discovered_tools")?).map_err(|_| Problem::Internal)?;
        if !tools.iter().any(|t| t["name"] == fields["tool"]) {
            return Err(Problem::LifecycleConflict(format!(
                "The MCP server did not offer {} when it was last verified.",
                fields["tool"].as_str().ok_or(Problem::Internal)?
            )));
        }
    } else if provider == "http" {
        let config: Value =
            serde_json::from_str(c.try_get("config")?).map_err(|_| Problem::Internal)?;
        let globs: Vec<String> = serde_json::from_value(config["allowedPaths"].clone())
            .map_err(|_| Problem::Internal)?;
        let path = fields["path"].as_str().ok_or(Problem::Internal)?;
        let call = Call::prepare(
            config["baseUrl"].as_str().ok_or(Problem::Internal)?,
            &globs,
            fields["method"].as_str().ok_or(Problem::Internal)?,
            path,
            &query,
        )
        .map_err(|e| match e {
            ScopeError::Path => {
                let clean = path
                    .chars()
                    .map(|c| if c.is_control() { '?' } else { c })
                    .collect::<String>();
                let limited =
                    String::from_utf16_lossy(&clean.encode_utf16().take(200).collect::<Vec<_>>());
                Problem::ForbiddenMessage(format!(
                    "path {limited} is not allowed on this connection"
                ))
            }
            ScopeError::Normalized => Problem::ForbiddenDetail(
                "the path changes when normalized; it is not allowed on this connection",
            ),
            _ => Problem::Internal,
        })?;
        fields["url"] = json!(call.url());
    }
    Ok(fields)
}
