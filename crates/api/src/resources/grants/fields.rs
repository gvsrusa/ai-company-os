use super::super::{input, integration_input::string, valid_dto_uuid};
use crate::{
    http::Problem,
    tenants::{issue, type_name},
};
use axum::extract::Request;
use serde_json::{Value, json};

fn operation(s: &str) -> bool {
    let Some((method, target)) = s.split_once(' ') else {
        return false;
    };
    let len = target.encode_utf16().count();
    if target.chars().any(input::js_whitespace) {
        return false;
    }
    match method {
        "GET" | "PUT" | "POST" | "DELETE" | "OPTIONS" | "HEAD" | "PATCH" | "TRACE" => {
            target.starts_with('/') && len <= 301
        }
        "SEND" | "RECEIVE" => (1..=300).contains(&len),
        "EVENT" => {
            (1..=200).contains(&len)
                && target.as_bytes()[0].is_ascii_alphanumeric()
                && target
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
        }
        _ => false,
    }
}
pub(super) fn request(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    for key in ["consumerApplicationId", "interfaceId"] {
        if string(key, obj.get(key), &mut errors).is_some_and(|s| !valid_dto_uuid(s)) {
            errors.push(issue(key, "Invalid UUID"));
        }
    }
    if !matches!(
        obj.get("environment").and_then(Value::as_str),
        Some("development" | "staging" | "production")
    ) {
        errors.push(issue(
            "environment",
            r#"Invalid option: expected one of "development"|"staging"|"production""#,
        ));
    }
    match obj.get("operations") {
        Some(Value::Array(ops)) => {
            for (i, v) in ops.iter().enumerate() {
                let key = format!("operations.{i}");
                if string(&key, Some(v), &mut errors).is_some_and(|s| !operation(s)) {
                    errors.push(issue(&key,r#"must look like "GET /orders/{orderId}", "SEND orders.created" or "EVENT orders.order-created""#));
                }
            }
            if ops.is_empty() {
                errors.push(issue(
                    "operations",
                    "Too small: expected array to have >=1 items",
                ));
            }
            if ops.len() > 100 {
                errors.push(issue(
                    "operations",
                    "Too big: expected array to have <=100 items",
                ));
            }
        }
        v => errors.push(issue(
            "operations",
            &format!("Invalid input: expected array, received {}", type_name(v)),
        )),
    }
    let reason = input::text(
        obj.get("justification"),
        "justification",
        1,
        2000,
        &mut errors,
    );
    input::check_keys(
        obj,
        &[
            "consumerApplicationId",
            "interfaceId",
            "environment",
            "operations",
            "justification",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let mut data = Value::Object(obj.clone());
    data["justification"] = json!(reason);
    Ok(data)
}
pub(super) struct Decision {
    pub outcome: String,
    pub reason: String,
    pub days: i32,
}
pub(super) fn decision(req: &Request, revoke: bool) -> Result<Decision, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let outcome = if revoke {
        Some("revoked")
    } else {
        obj.get("decision").and_then(Value::as_str)
    };
    if !revoke && !matches!(outcome, Some("approved" | "rejected")) {
        errors.push(issue(
            "decision",
            r#"Invalid option: expected one of "approved"|"rejected""#,
        ));
    }
    let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
    let days = if revoke {
        0
    } else {
        input::bounded_integer(obj, "expiresInDays", 90, 1, 365, &mut errors)
    };
    input::check_keys(
        obj,
        if revoke {
            &["reason"]
        } else {
            &["decision", "reason", "expiresInDays"]
        },
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Decision {
        outcome: outcome.ok_or(Problem::Internal)?.into(),
        reason: reason.ok_or(Problem::Internal)?.into(),
        days,
    })
}
