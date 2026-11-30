use crate::{
    http::Problem,
    resources::{input, valid_dto_uuid},
    tenants::{issue, type_name},
};
use axum::extract::Request;
use serde_json::{Value, json};

pub(super) fn parse(req: &Request, creating: bool) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut out = json!({});
    let mut errors = vec![];
    if creating || obj.contains_key("title") {
        out["title"] = json!(input::text(obj.get("title"), "title", 1, 300, &mut errors));
    }
    if let Some(v) = obj.get("description") {
        out["description"] = json!(input::text(Some(v), "description", 0, 5000, &mut errors));
    } else if creating {
        out["description"] = json!("");
    }
    if let Some(v) = obj.get("ownerUserId") {
        match v.as_str() {
            Some(s) if valid_dto_uuid(s) => out["ownerUserId"] = json!(s),
            Some(_) => errors.push(issue("ownerUserId", "Invalid UUID")),
            None => errors.push(issue(
                "ownerUserId",
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(Some(v))
                ),
            )),
        }
    }
    if !creating && let Some(v) = obj.get("status") {
        if matches!(
            v.as_str(),
            Some("proposed" | "active" | "achieved" | "abandoned")
        ) {
            out["status"] = v.clone();
        } else {
            errors.push(issue(
                "status",
                r#"Invalid option: expected one of "proposed"|"active"|"achieved"|"abandoned""#,
            ));
        }
    }
    if let Some(v) = obj.get("targetDate") {
        match v {
            Value::Null => out["targetDate"] = Value::Null,
            Value::String(s)
                if s.len() == 10
                    && s.bytes().enumerate().all(|(i, b)| {
                        if i == 4 || i == 7 {
                            b == b'-'
                        } else {
                            b.is_ascii_digit()
                        }
                    })
                    && chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok() =>
            {
                out["targetDate"] = v.clone()
            }
            Value::String(_) => errors.push(issue("targetDate", "Invalid ISO date")),
            _ => errors.push(issue(
                "targetDate",
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(Some(v))
                ),
            )),
        }
    } else if creating {
        out["targetDate"] = Value::Null;
    }
    let keys: &[&str] = if creating {
        &["title", "description", "ownerUserId", "targetDate"]
    } else {
        &[
            "title",
            "description",
            "ownerUserId",
            "status",
            "targetDate",
        ]
    };
    input::check_keys(obj, keys, &mut errors);
    if !creating && !keys.iter().any(|k| obj.contains_key(*k)) {
        errors.push(issue("(body)", "at least one field is required"));
    }
    if errors.is_empty() {
        Ok(out)
    } else {
        Err(input::invalid(errors))
    }
}
