use super::*;
use crate::tenants::{issue, type_name};
use std::collections::HashSet;

const KEYS: &[&str] = &[
    "key",
    "title",
    "description",
    "acceptanceCriteria",
    "dependsOn",
    "selected",
    "requirementIds",
];

fn strings(name: &str, field: &str, value: &Value, errors: &mut Vec<Value>) -> Value {
    let Some(items) = value.as_array() else {
        errors.push(issue(
            field,
            &format!(
                "Invalid input: expected array, received {}",
                type_name(Some(value))
            ),
        ));
        return Value::Null;
    };
    let mut parsed = Vec::new();
    for (i, v) in items.iter().enumerate() {
        let p = format!("{field}.{i}");
        let item = match name {
            "acceptanceCriteria" => input::text(Some(v), &p, 1, 500, errors),
            "dependsOn" => task_key(&p, Some(v), errors),
            _ => uuid(&p, Some(v), errors),
        };
        if let Some(s) = item {
            parsed.push(s);
        }
    }
    let max = match name {
        "acceptanceCriteria" => 20,
        "dependsOn" => 30,
        _ => 50,
    };
    if items.len() > max {
        errors.push(issue(
            field,
            &format!("Too big: expected array to have <={max} items"),
        ));
    }
    if name == "requirementIds"
        && parsed.len() == items.len()
        && parsed.iter().collect::<HashSet<_>>().len() != items.len()
    {
        errors.push(issue(field, "each requirement may appear once"));
    }
    json!(parsed)
}
fn entry(index: usize, value: &Value, errors: &mut Vec<Value>) -> Value {
    let path = format!("tasks.{index}");
    let Some(obj) = value.as_object() else {
        errors.push(issue(
            &path,
            &format!(
                "Invalid input: expected object, received {}",
                type_name(Some(value))
            ),
        ));
        return Value::Null;
    };
    let mut dto = json!({"key":task_key(&format!("{path}.key"),obj.get("key"),errors)});
    for name in &KEYS[1..] {
        let Some(v) = obj.get(*name) else {
            continue;
        };
        let field = format!("{path}.{name}");
        dto[*name] = match *name {
            "title" => json!(input::text(Some(v), &field, 1, 300, errors)),
            "description" => json!(input::text(Some(v), &field, 0, 10000, errors)),
            "selected" => {
                if !v.is_boolean() {
                    errors.push(issue(
                        &field,
                        &format!(
                            "Invalid input: expected boolean, received {}",
                            type_name(Some(v))
                        ),
                    ));
                }
                v.clone()
            }
            _ => strings(name, &field, v, errors),
        };
    }
    let mut extra = Vec::new();
    input::check_keys(obj, KEYS, &mut extra);
    for mut e in extra {
        e["path"] = json!(path);
        errors.push(e);
    }
    if dto["key"].is_string() && !KEYS[1..].iter().any(|k| obj.contains_key(*k)) {
        errors.push(issue(&path, "at least one field besides key is required"));
    }
    dto
}

// Zod runs object refinements after range, format and unknown-key errors, provided the field types matched.
fn valid_types(v: &Value) -> bool {
    v["key"].is_string()
        && KEYS[1..].iter().all(|name| {
            v.get(*name).is_none_or(|value| match *name {
                "title" | "description" => value.is_string(),
                "selected" => value.is_boolean(),
                _ => value
                    .as_array()
                    .is_some_and(|items| items.iter().all(Value::is_string)),
            })
        })
}

pub(super) fn parse(req: &Request) -> Result<Vec<Value>, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let field = obj.get("tasks");
    let mut edits = Vec::new();
    if let Some(items) = field.and_then(Value::as_array) {
        for (i, v) in items.iter().enumerate() {
            edits.push(entry(i, v, &mut errors));
        }
        if items.is_empty() {
            errors.push(issue(
                "tasks",
                "Too small: expected array to have >=1 items",
            ));
        }
        if items.len() > 30 {
            errors.push(issue("tasks", "Too big: expected array to have <=30 items"));
        }
    } else {
        errors.push(issue(
            "tasks",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(field)
            ),
        ));
    }
    input::check_keys(obj, &["tasks"], &mut errors);
    if field
        .and_then(Value::as_array)
        .is_some_and(|items| items.iter().all(valid_types))
        && edits
            .iter()
            .filter_map(|v| v["key"].as_str())
            .collect::<HashSet<_>>()
            .len()
            != edits.len()
    {
        errors.push(issue("tasks", "each key may appear once"));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(edits)
}
