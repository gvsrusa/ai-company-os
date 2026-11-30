use super::*;
use serde_json::Map;
const CREATE: &[&str] = &[
    "slug",
    "name",
    "roleTitle",
    "instructions",
    "allowedTools",
    "modelRoute",
    "modelRoutes",
    "workerPoolId",
    "designRole",
];
const UPDATE: &[&str] = &[
    "name",
    "roleTitle",
    "instructions",
    "allowedTools",
    "modelRoute",
    "modelRoutes",
    "status",
    "departmentId",
    "reportsToAgentId",
    "workerPoolId",
    "designRole",
];

pub(super) fn parse(req: &Request, create: bool) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let fields = if create { CREATE } else { UPDATE };
    let mut data = json!({});
    for &field in fields {
        let value = obj.get(field);
        if !create && value.is_none() {
            continue;
        }
        match field {
            "slug" => {
                if let Some(s) = integration_input::string(field, value, &mut errors) {
                    input::check_slug(s, &mut errors);
                    data[field] = json!(s);
                }
            }
            "name" | "roleTitle" | "instructions" => {
                data[field] = json!(input::text(
                    value,
                    field,
                    1,
                    if field == "instructions" { 20_000 } else { 200 },
                    &mut errors
                ))
            }
            "allowedTools" if value.is_none() => data[field] = json!([]),
            "allowedTools" | "modelRoutes" if value.is_some() => {
                data[field] = json!(grants::names(obj, field, &mut errors))
            }
            "modelRoute" if value.is_some() => {
                data[field] = json!(grants::route(value, field, &mut errors))
            }
            "status" => choice(
                obj,
                field,
                &["active", "paused", "retired"],
                &mut data,
                &mut errors,
            ),
            "designRole" if value.is_none() => data[field] = json!("none"),
            "designRole" => choice(
                obj,
                field,
                &["creative_director", "product_designer", "none"],
                &mut data,
                &mut errors,
            ),
            "departmentId" | "reportsToAgentId" | "workerPoolId" => {
                if let Some(v) = value
                    && !v.is_null()
                {
                    if let Some(s) = integration_input::string(field, Some(v), &mut errors) {
                        if !valid_dto_uuid(s) {
                            errors.push(issue(field, "Invalid UUID"));
                        }
                        data[field] = json!(s);
                    }
                } else {
                    data[field] = Value::Null;
                }
            }
            _ => {}
        }
    }
    input::check_keys(obj, fields, &mut errors);
    if errors.is_empty() {
        let single = obj.contains_key("modelRoute");
        let multi = obj.contains_key("modelRoutes");
        if create && single == multi {
            errors.push(issue(
                "modelRoutes",
                "give exactly one of modelRoute or modelRoutes",
            ));
        }
        if !create {
            if obj.is_empty() {
                errors.push(issue("(body)", "at least one field is required"));
            }
            if single && multi {
                errors.push(issue(
                    "modelRoutes",
                    "give at most one of modelRoute or modelRoutes",
                ));
            }
        }
    }
    if errors.is_empty() {
        Ok(data)
    } else {
        Err(input::invalid(errors))
    }
}
fn choice(
    obj: &Map<String, Value>,
    key: &str,
    values: &[&str],
    data: &mut Value,
    errors: &mut Vec<Value>,
) {
    let value = obj.get(key).and_then(Value::as_str);
    if !value.is_some_and(|s| values.contains(&s)) {
        let spec = values
            .iter()
            .map(|s| json!(s).to_string())
            .collect::<Vec<_>>()
            .join("|");
        errors.push(issue(
            key,
            &format!("Invalid option: expected one of {spec}"),
        ));
    }
    data[key] = json!(value);
}
