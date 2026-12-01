//! OpenAPI cross-field rules evaluated after structural validation.
use super::{map_entries, servers};
use regex::Regex;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

static TEMPLATE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{[^/}]+\}").unwrap());
const METHODS: [&str; 8] = [
    "get", "post", "put", "delete", "patch", "options", "head", "trace",
];

pub(super) fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
fn schema(value: &Value, path: &str, errors: &mut Vec<String>) {
    if value.get("$ref").is_none() && value["type"] == "array" && !truthy(&value["items"]) {
        errors.push(format!(
            "`{path}` is an array, so it must include an `items` schema."
        ));
    }
}
fn media(holder: &Value, path: &str, errors: &mut Vec<String>) {
    for (name, content) in map_entries(holder.get("content")) {
        schema(
            &content["schema"],
            &format!("{path}/content/{name}/schema"),
            errors,
        );
    }
}
fn list(names: &[String]) -> String {
    match names {
        [one] => one.clone(),
        [left, right] => format!("{left} and {right}"),
        [head @ .., last] => format!("{}, and {last}", head.join(", ")),
        [] => String::new(),
    }
}
fn declared<'a>(holder: &'a Value, path: &str, errors: &mut Vec<String>) -> Vec<&'a Value> {
    let mut params = vec![];
    for p in holder["parameters"].as_array().into_iter().flatten() {
        if p.get("$ref").is_none() && p.is_object() {
            params.push(p);
        }
    }
    // Keep duplicate diagnoses in parameter declaration order, including repeated pairs.
    let mut counts = HashMap::new();
    for p in &params {
        *counts.entry((&p["in"], &p["name"])).or_insert(0usize) += 1;
    }
    for p in &params {
        let count = counts.get_mut(&(&p["in"], &p["name"])).unwrap();
        *count -= 1;
        for _ in 0..(*count).min(20usize.saturating_sub(errors.len())) {
            errors.push(format!(
                "Found multiple `{}` parameters named `{}` in `{path}`.",
                p["in"].as_str().unwrap_or_default(),
                p["name"].as_str().unwrap_or_default()
            ));
        }
    }
    params
}
fn parameters(item: &Value, path: &str, op: &Value, op_path: &str, errors: &mut Vec<String>) {
    let inherited = declared(item, path, errors);
    let mut combined = declared(op, op_path, errors);
    let mut seen: HashSet<_> = combined
        .iter()
        .map(|p| (p["in"].as_str(), p["name"].as_str()))
        .collect();
    for p in inherited {
        if seen.insert((p["in"].as_str(), p["name"].as_str())) {
            combined.push(p);
        }
    }
    let mut names = vec![];
    let mut found = HashSet::new();
    for token in TEMPLATE.find_iter(path) {
        if found.insert(token.as_str()) {
            names.push(token.as_str());
        }
    }
    for p in &combined {
        if p["in"] != "path" {
            continue;
        }
        let name = p["name"].as_str().unwrap_or_default();
        if p["required"] != true {
            errors.push(format!("Path parameters cannot be optional. Set `required=true` for the `{name}` parameter at `{op_path}`."));
        }
        let token = format!("{{{name}}}");
        if let Some(i) = names.iter().position(|n| *n == token) {
            names.remove(i);
        } else {
            errors.push(format!("`{op_path}` has a path parameter named `{name}`, but there is no corresponding `{token}` in the path string."));
            // The reference validator consumes the last placeholder when an unmatched parameter is encountered.
            names.pop();
        }
    }
    if !names.is_empty() {
        let formatted = list(&names.iter().map(|s| format!("`{s}`")).collect::<Vec<_>>());
        errors.push(format!(
            "`{op_path}` is missing path parameter(s) for {formatted}."
        ));
    }
    for p in combined {
        let id = format!(
            "{op_path}/parameters/{}",
            p["name"].as_str().unwrap_or_default()
        );
        if !truthy(&p["schema"]) && truthy(&p["content"]) {
            let count = p["content"].as_object().map_or(0, |m| m.len());
            if count != 1 {
                errors.push(format!(
                    "`{id}` must have exactly one media type in `content`, but found {count}."
                ));
            } else {
                media(p, &id, errors);
            }
        }
        schema(&p["schema"], &id, errors);
    }
}
pub(super) fn errors(doc: &Value, version31: bool) -> Vec<String> {
    let mut errors = vec![];
    servers::errors(doc, "", &mut errors);
    let mut ids = HashSet::new();
    for (name, item) in map_entries(doc.get("paths")) {
        if !name.starts_with('/') || !item.is_object() {
            continue;
        }
        let path = format!("/paths{name}");
        servers::errors(item, &path, &mut errors);
        for method in METHODS {
            let Some(op) = item.get(method) else { continue };
            let id = format!("{path}/{method}");
            servers::errors(op, &id, &mut errors);
            if let Some(name) = op["operationId"].as_str().filter(|s| !s.is_empty())
                && !ids.insert(name)
            {
                errors.push(format!(
                    "The operationId `{name}` is duplicated and must be made unique."
                ));
            }
            parameters(item, &path, op, &id, &mut errors);
            for (status, resp) in map_entries(op.get("responses")) {
                if resp.get("$ref").is_some() {
                    continue;
                }
                let at = format!("{id}/responses/{status}");
                for (name, header) in map_entries(resp.get("headers")) {
                    if header.get("$ref").is_some() {
                        continue;
                    }
                    let hp = format!("{at}/headers/{name}");
                    if header["schema"].is_object() && header["schema"].get("$ref").is_none() {
                        schema(&header["schema"], &hp, &mut errors);
                    } else {
                        media(header, &hp, &mut errors);
                    }
                }
                media(resp, &at, &mut errors);
            }
        }
    }
    if version31 {
        if ["paths", "webhooks", "components"]
            .iter()
            .all(|k| doc[k].as_object().is_none_or(|m| m.is_empty()))
        {
            errors.push("OpenAPI 3.1 definitions must contain at least one entry in either `paths`, `webhooks`, or `components`.".into());
        }
    } else {
        for (group, value) in map_entries(doc.get("components")) {
            for (key, _) in map_entries(Some(value)) {
                if key.is_empty()
                    || !key
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
                {
                    errors.push(format!("`/components/{group}/{key}` has an invalid name. Component names should match against: /^[a-zA-Z0-9.-_]+$/"));
                }
            }
        }
    }
    errors.truncate(20);
    errors
}
