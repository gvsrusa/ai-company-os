use super::*;
use crate::tenants::type_name;

pub(super) fn parse(req: &Request, create: bool) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let mut keys = vec!["title", "description", "acceptanceCriteria"];
    let mut data = content(obj, create, &mut errors);
    let refs = if create {
        ["repositoryId", "designBriefId", "reviewerUserId"]
    } else {
        ["reviewerUserId", "repositoryId", "designBriefId"]
    };
    for key in refs {
        keys.push(key);
        match obj.get(key) {
            Some(v) if !v.is_null() => {
                if let Some(s) = integration_input::string(key, Some(v), &mut errors) {
                    if !valid_dto_uuid(s) {
                        errors.push(issue(key, "Invalid UUID"));
                    }
                    data[key] = json!(s);
                }
            }
            Some(_) => data[key] = Value::Null,
            None if create => data[key] = Value::Null,
            _ => {}
        }
    }
    input::check_keys(obj, &keys, &mut errors);
    if !create && obj.is_empty() {
        errors.push(issue("(body)", "at least one field is required"));
    }
    if errors.is_empty() {
        Ok(data)
    } else {
        Err(input::invalid(errors))
    }
}

pub(in crate::resources) fn content(
    obj: &serde_json::Map<String, Value>,
    create: bool,
    errors: &mut Vec<Value>,
) -> Value {
    let mut data = json!({});
    if create || obj.contains_key("title") {
        data["title"] = json!(input::text(obj.get("title"), "title", 1, 300, errors));
    }
    if let Some(v) = obj.get("description") {
        data["description"] = json!(input::text(Some(v), "description", 0, 10_000, errors));
    } else if create {
        data["description"] = json!("");
    }
    if let Some(v) = obj.get("acceptanceCriteria") {
        if let Some(items) = v.as_array() {
            let parsed: Vec<_> = items
                .iter()
                .enumerate()
                .map(|(i, v)| {
                    input::text(Some(v), &format!("acceptanceCriteria.{i}"), 1, 500, errors)
                })
                .collect();
            if items.len() > 20 {
                errors.push(issue(
                    "acceptanceCriteria",
                    "Too big: expected array to have <=20 items",
                ));
            }
            data["acceptanceCriteria"] = json!(parsed);
        } else {
            errors.push(issue(
                "acceptanceCriteria",
                &format!(
                    "Invalid input: expected array, received {}",
                    type_name(Some(v))
                ),
            ));
        }
    } else if create {
        data["acceptanceCriteria"] = json!([]);
    }
    data
}
