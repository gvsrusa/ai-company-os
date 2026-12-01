use super::{map_entries, spec::truthy};
use serde_json::Value;

const TYPES: &str = "Must be one of: `apiKey`, `http`, `oauth2`, `openIdConnect`, `mutualTLS`.";
const OWNERS: [(&str, &str); 6] = [
    ("name", "apiKey"),
    ("in", "apiKey"),
    ("scheme", "http"),
    ("bearerFormat", "http"),
    ("flows", "oauth2"),
    ("openIdConnectUrl", "openIdConnect"),
];

pub(super) fn js_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(a) => a
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    js_string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        _ => value.to_string(),
    }
}

/// These cross-type errors take precedence over JSON Schema oneOf diagnostics.
pub(super) fn errors(doc: &Value) -> Vec<String> {
    let mut errors = Vec::new();
    for (name, s) in map_entries(doc["components"].get("securitySchemes")) {
        if !(s.is_object() || s.is_array()) || s.get("$ref").is_some() {
            continue;
        }
        let id = format!("`/components/securitySchemes/{name}`");
        let kind = &s["type"];
        if !truthy(kind) {
            errors.push(format!("{id} is missing required property `type`. {TYPES}"));
            continue;
        }
        let ty = js_string(kind);
        let required = match ty.as_str() {
            "apiKey" => &["name", "in"][..],
            "http" => &["scheme"][..],
            "oauth2" => &["flows"][..],
            "openIdConnect" => &["openIdConnectUrl"][..],
            "mutualTLS" => &[][..],
            "basic" => {
                errors.push(format!("{id} uses `type: basic`, which is a Swagger 2.0 value. In OpenAPI 3.x use `type: http` with `scheme: basic` instead."));
                continue;
            }
            _ => {
                errors.push(format!("{id} has an invalid `type`: `{ty}`. {TYPES}"));
                continue;
            }
        };
        for &prop in required {
            if s.get(prop).is_none() {
                errors.push(format!(
                    "{id} (`type: {ty}`) is missing required property `{prop}`."
                ));
            }
        }
        for (property, owner) in OWNERS {
            if owner != ty && s.get(property).is_some() {
                errors.push(format!("{id} (`type: {ty}`) includes `{property}`, which is only valid for `type: {owner}` schemes."));
            }
        }
        if ty == "apiKey"
            && let Some(location) = s["in"].as_str()
            && !matches!(location, "query" | "header" | "cookie")
        {
            errors.push(format!("{id} has an invalid `in` value: `{location}`. Must be one of: `query`, `header`, `cookie`."));
        }
        if ty == "oauth2"
            && (s["flows"].as_object().is_some_and(|m| m.is_empty())
                || s["flows"].as_array().is_some_and(|a| a.is_empty()))
        {
            errors.push(format!("{id} has empty `flows`. At least one grant type is required: `implicit`, `password`, `clientCredentials`, or `authorizationCode`."));
        }
    }
    errors.truncate(20);
    errors
}
