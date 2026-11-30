use super::*;
use crate::tenants::type_name;

fn uuid(v: Option<&Value>, path: &str, errors: &mut Vec<Value>) -> Option<String> {
    let raw = integration_input::string(path, v, errors)?;
    if !valid_dto_uuid(raw) {
        errors.push(issue(path, "Invalid UUID"));
    }
    Some(raw.to_ascii_lowercase())
}

fn correction(v: Option<&Value>, errors: &mut Vec<Value>) -> Value {
    let Some(obj) = v.and_then(Value::as_object) else {
        errors.push(issue(
            "correction",
            &format!("Invalid input: expected object, received {}", type_name(v)),
        ));
        return Value::Null;
    };
    let mut data = json!({"kind":obj.get("kind")});
    let keys: &[&str] = match data["kind"].as_str() {
        Some("invalidated") => &["kind"],
        Some("superseded") => {
            for key in ["successorId", "currentId"] {
                data[key] = json!(uuid(obj.get(key), &format!("correction.{key}"), errors));
            }
            let flag = obj.get("currentInvalidated");
            if !flag.is_some_and(Value::is_boolean) {
                errors.push(issue(
                    "correction.currentInvalidated",
                    &format!(
                        "Invalid input: expected boolean, received {}",
                        type_name(flag)
                    ),
                ));
            }
            data["currentInvalidated"] = json!(flag);
            &["kind", "successorId", "currentId", "currentInvalidated"]
        }
        _ => {
            errors.push(issue(
                "correction.kind",
                "Invalid discriminator value. Expected 'superseded' | 'invalidated'",
            ));
            return data;
        }
    };
    let mut extra = vec![];
    input::check_keys(obj, keys, &mut extra);
    for mut err in extra {
        err["path"] = json!("correction");
        errors.push(err);
    }
    data
}

pub(super) fn parse(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let outcome = obj
        .get("outcome")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "follow_up" | "no_change"))
        .ok_or_else(|| {
            input::invalid(vec![issue(
                "outcome",
                "Invalid discriminator value. Expected 'no_change' | 'follow_up'",
            )])
        })?;
    let mut data = json!({"outcome":outcome,"transitionId":uuid(obj.get("transitionId"),"transitionId",&mut errors),"correction":correction(obj.get("correction"),&mut errors)});
    let keys: &[&str] = if outcome == "no_change" {
        data["reason"] = json!(input::text(
            obj.get("reason"),
            "reason",
            1,
            2000,
            &mut errors
        ));
        &["outcome", "transitionId", "correction", "reason"]
    } else {
        data["title"] = json!(input::text(obj.get("title"), "title", 1, 300, &mut errors));
        let criteria = obj.get("acceptanceCriteria");
        if let Some(entries) = criteria.and_then(Value::as_array) {
            data["acceptanceCriteria"] = json!(
                entries
                    .iter()
                    .enumerate()
                    .map(|(i, v)| input::text(
                        Some(v),
                        &format!("acceptanceCriteria.{i}"),
                        1,
                        500,
                        &mut errors
                    ))
                    .collect::<Vec<_>>()
            );
            if entries.is_empty() {
                errors.push(issue(
                    "acceptanceCriteria",
                    "Too small: expected array to have >=1 items",
                ));
            }
            if entries.len() > 20 {
                errors.push(issue(
                    "acceptanceCriteria",
                    "Too big: expected array to have <=20 items",
                ));
            }
        } else {
            errors.push(issue(
                "acceptanceCriteria",
                &format!(
                    "Invalid input: expected array, received {}",
                    type_name(criteria)
                ),
            ));
        }
        &[
            "outcome",
            "transitionId",
            "correction",
            "title",
            "acceptanceCriteria",
        ]
    };
    input::check_keys(obj, keys, &mut errors);
    if errors.is_empty() {
        Ok(data)
    } else {
        Err(input::invalid(errors))
    }
}
