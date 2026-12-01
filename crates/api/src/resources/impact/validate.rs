use super::*;
use crate::tenants::{issue, type_name};
use std::sync::LazyLock;

const PATTERN: &str = r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$";
pub(super) static VERSION: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::RegexBuilder::new(PATTERN)
        .unicode(false)
        .build()
        .unwrap()
});
pub(super) fn candidate_fields(req: &Request, require_version: bool) -> Result<Value, Problem> {
    let fields = input::object(req)?;
    let mut errors = vec![];
    let order = if require_version {
        ["semanticVersion", "contract"]
    } else {
        ["contract", "semanticVersion"]
    };
    for field in order {
        let value = fields.get(field);
        if field == "contract" {
            if !value.is_some_and(Value::is_object) {
                errors.push(issue(
                    field,
                    &format!(
                        "Invalid input: expected record, received {}",
                        type_name(value)
                    ),
                ));
            }
        } else if require_version || value.is_some() {
            match value.and_then(Value::as_str) {
                None => errors.push(issue(
                    field,
                    &format!(
                        "Invalid input: expected string, received {}",
                        type_name(value)
                    ),
                )),
                Some(v) if !VERSION.is_match(v) => errors.push(issue(
                    field,
                    &format!("Invalid string: must match pattern /{PATTERN}/"),
                )),
                _ => {}
            }
        }
    }
    input::check_keys(fields, &order, &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Value::Object(fields.clone()))
}

pub(super) fn require_valid(
    protocol: &str,
    checked: &Value,
    candidate: bool,
) -> Result<(), Problem> {
    if checked["ok"] == true {
        return Ok(());
    }
    let label = match protocol {
        "openapi" => "OpenAPI document",
        "asyncapi" => "AsyncAPI document",
        "json_schema_event" => "JSON Schema (Draft 2020-12) event schema",
        _ => return Err(Problem::Internal),
    };
    let which = if candidate { "candidate" } else { "contract" };
    let errors = checked["errors"]
        .as_array()
        .ok_or(Problem::Internal)?
        .iter()
        .map(|v| {
            v.as_str()
                .map(|s| issue("contract", s))
                .ok_or(Problem::Internal)
        })
        .collect::<Result<Vec<_>, _>>()?;
    Err(Problem::ValidationDetail(
        format!("The {which} is not a valid, self-contained {label}."),
        json!(errors),
    ))
}

pub(super) async fn validate_contract(protocol: &str, doc: &Value) -> Result<Value, Problem> {
    match protocol {
        "asyncapi" => Ok(aicos_catalog::asyncapi::validate(doc)),
        "json_schema_event" => serde_json::from_str(&aicos_catalog::event_schema::validate(doc))
            .map_err(|_| Problem::Internal),
        "openapi" => {
            let checked = aicos_catalog::openapi::check(doc);
            if checked["ok"] != true {
                return Ok(checked);
            }
            Ok(
                json!({"ok":true,"protocol":protocol,"specVersion":checked["openapi"],"title":checked["title"],"operations":checked["operations"]}),
            )
        }
        _ => Err(Problem::Internal),
    }
}
