use crate::{
    http::Problem,
    resources::input,
    tenants::{issue, type_name},
};
use axum::extract::Request;
use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) fn requested(req: &Request) -> Result<&[Value], Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let field = obj.get("requiredChecks");
    let list = field.and_then(Value::as_array);
    if let Some(items) = list {
        let mut distinct = HashSet::new();
        let mut can_refine = true;
        for (i, check) in items.iter().enumerate() {
            let prefix = format!("requiredChecks.{i}");
            let Some(item) = check.as_object() else {
                errors.push(issue(
                    &prefix,
                    &format!(
                        "Invalid input: expected object, received {}",
                        type_name(Some(check))
                    ),
                ));
                can_refine = false;
                continue;
            };
            let name = item.get("name");
            let id = item.get("appId");
            match name.and_then(Value::as_str) {
                Some("") => errors.push(issue(
                    &format!("{prefix}.name"),
                    "Too small: expected string to have >=1 characters",
                )),
                Some(s) if s.encode_utf16().count() > 200 => errors.push(issue(
                    &format!("{prefix}.name"),
                    "Too big: expected string to have <=200 characters",
                )),
                Some(_) => (),
                None => {
                    can_refine = false;
                    errors.push(issue(
                        &format!("{prefix}.name"),
                        &format!(
                            "Invalid input: expected string, received {}",
                            type_name(name)
                        ),
                    ));
                }
            }
            match id {
                Some(Value::Null) => (),
                Some(Value::String(s)) => {
                    if !(1..=20).contains(&s.len())
                        || s.starts_with('0')
                        || !s.bytes().all(|b| b.is_ascii_digit())
                    {
                        errors.push(issue(&format!("{prefix}.appId"), "must be a GitHub App id"));
                    }
                }
                _ => {
                    can_refine = false;
                    errors.push(issue(
                        &format!("{prefix}.appId"),
                        &format!("Invalid input: expected string, received {}", type_name(id)),
                    ));
                }
            }
            let mut extras = vec![];
            input::check_keys(item, &["name", "appId"], &mut extras);
            for mut error in extras {
                error["path"] = json!(prefix);
                errors.push(error);
            }
            distinct.insert((check["name"].as_str(), check["appId"].as_str()));
        }
        if items.len() > 25 {
            errors.push(issue(
                "requiredChecks",
                "Too big: expected array to have <=25 items",
            ));
        }
        if can_refine && items.len() <= 25 && distinct.len() != items.len() {
            errors.push(issue(
                "requiredChecks",
                "each required check may be listed once",
            ));
        }
    } else {
        errors.push(issue(
            "requiredChecks",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(field)
            ),
        ));
    }
    input::check_keys(obj, &["requiredChecks"], &mut errors);
    if errors.is_empty() {
        Ok(list.ok_or(Problem::Internal)?.as_slice())
    } else {
        Err(input::invalid(errors))
    }
}

pub(super) fn match_observed(
    requested: &[Value],
    observed: &[Value],
) -> Result<Vec<Value>, Problem> {
    let mut errors = vec![];
    let mut checks = vec![];
    for (i, c) in requested.iter().enumerate() {
        let producers = observed
            .iter()
            .filter(|o| o["name"] == c["name"])
            .collect::<Vec<_>>();
        let found = producers
            .iter()
            .find(|o| c["appId"].is_null() || o["appId"] == c["appId"]);
        let path = format!("requiredChecks.{i}");
        let Some(found) = found else {
            let message = if c["appId"].is_null() {
                "No tracked pull request of this repository reported a check with this name. Refresh a pull request whose CI runs it."
            } else {
                "No tracked pull request of this repository reported this check from this app."
            };
            errors.push(issue(&path, message));
            continue;
        };
        // The observation list has one entry per name and producer.
        if c["appId"].is_null() && producers.len() > 1 {
            let labels = producers
                .iter()
                .map(|o| {
                    o["appSlug"]
                        .as_str()
                        .or(o["appId"].as_str())
                        .unwrap_or("unknown app")
                })
                .collect::<Vec<_>>()
                .join(", ");
            let name = c["name"].as_str().ok_or(Problem::Internal)?;
            errors.push(issue(&format!("{path}.appId"),&format!("Several apps report a check named \"{name}\" ({labels}). Choose the app that must produce it.")));
        } else {
            checks.push(json!({"name":c["name"],"appId":c["appId"],"appSlug":found["appSlug"]}));
        }
    }
    if errors.is_empty() {
        Ok(checks)
    } else {
        Err(Problem::InvalidInput(
            "Some required checks were not observed.",
            Value::Array(errors),
        ))
    }
}
