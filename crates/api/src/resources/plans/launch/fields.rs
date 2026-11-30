use super::*;

const KEYS: &[&str] = &[
    "taskId",
    "agentId",
    "repositoryId",
    "expiresAt",
    "testRepair",
    "publishOnlyIfGreen",
    "repositoryChangeRequired",
    "baselineCheckId",
    "expectedVersion",
];

pub(super) fn parse(req: &Request) -> Result<Vec<Value>, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let mut items = vec![];
    let mut complete = true;
    if let Some(values) = obj.get("items").and_then(Value::as_array) {
        for (index, v) in values.iter().enumerate() {
            let path = format!("items.{index}");
            let Some(fields) = v.as_object() else {
                errors.push(issue(
                    &path,
                    &format!(
                        "Invalid input: expected object, received {}",
                        type_name(Some(v))
                    ),
                ));
                complete = false;
                continue;
            };
            for &name in KEYS {
                let field = format!("{path}.{name}");
                let value = fields.get(name);
                if value.is_none() && !matches!(name, "taskId" | "agentId" | "expectedVersion") {
                    continue;
                }
                match name {
                    "expectedVersion" => {
                        complete &= input::positive_integer(value, &field, &mut errors).is_some();
                    }
                    "expiresAt" => {
                        if let Some(time) = integration_input::string(&field, value, &mut errors) {
                            if aicos_stop_reports::report_timestamp_millis(time).is_none() {
                                errors.push(issue(&field, "Invalid ISO datetime"));
                            }
                        } else {
                            complete = false;
                        }
                    }
                    "testRepair" | "publishOnlyIfGreen" | "repositoryChangeRequired" => {
                        if !value.is_some_and(Value::is_boolean) {
                            errors.push(issue(
                                &field,
                                &format!(
                                    "Invalid input: expected boolean, received {}",
                                    type_name(value)
                                ),
                            ));
                            complete = false;
                        }
                    }
                    _ => {
                        complete &= uuid(&field, value, &mut errors).is_some();
                    }
                }
            }
            let mut extra = vec![];
            input::check_keys(fields, KEYS, &mut extra);
            for mut error in extra {
                error["path"] = json!(path);
                errors.push(error);
                complete = false;
            }
            items.push(v.clone());
        }
        if values.is_empty() {
            errors.push(issue(
                "items",
                "Too small: expected array to have >=1 items",
            ));
        }
        if values.len() > 30 {
            errors.push(issue("items", "Too big: expected array to have <=30 items"));
        }
    } else {
        errors.push(issue(
            "items",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(obj.get("items"))
            ),
        ));
        complete = false;
    }
    input::check_keys(obj, &["items"], &mut errors);
    if complete
        && items
            .iter()
            .filter_map(|v| v["taskId"].as_str())
            .collect::<HashSet<_>>()
            .len()
            != items.len()
    {
        errors.push(issue("items", "each task may appear once"));
    }
    if errors.is_empty() {
        Ok(items)
    } else {
        Err(input::invalid(errors))
    }
}
