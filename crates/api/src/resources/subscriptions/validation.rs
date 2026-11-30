use crate::{
    http::Problem,
    resources::{
        input,
        integration_input::{http_url, secret_ref, string},
        valid_dto_uuid,
    },
    tenants::{issue, type_name},
};
use axum::extract::Request;
use serde_json::{Value, json};
use std::collections::HashSet;
use url::Url;

pub(super) fn creation(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let name = input::text(obj.get("name"), "name", 1, 200, &mut errors);
    if name.is_some_and(|s| s.encode_utf16().count() > 100) {
        errors.push(issue(
            "name",
            "Too big: expected string to have <=100 characters",
        ));
    }
    let types = obj.get("eventTypes");
    if let Some(types) = types.and_then(Value::as_array) {
        let mut seen = HashSet::new();
        let mut all_strings = true;
        for (i, v) in types.iter().enumerate() {
            let path = format!("eventTypes.{i}");
            if let Some(t) = string(&path, Some(v), &mut errors) {
                seen.insert(t);
                if !(3..=64).contains(&t.len())
                    || !t.as_bytes()[0].is_ascii_uppercase()
                    || !t.bytes().all(|c| c.is_ascii_alphanumeric())
                {
                    errors.push(issue(&path, "must be an event name like ConnectionCreated"));
                }
            } else {
                all_strings = false;
            }
        }
        if types.is_empty() {
            errors.push(issue(
                "eventTypes",
                "Too small: expected array to have >=1 items",
            ));
        }
        if types.len() > 50 {
            errors.push(issue(
                "eventTypes",
                "Too big: expected array to have <=50 items",
            ));
        }
        if all_strings && types.len() != seen.len() {
            errors.push(issue("eventTypes", "event types must be distinct"));
        }
    } else {
        errors.push(issue(
            "eventTypes",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(types)
            ),
        ));
    }
    let target = http_url("targetUrl", obj.get("targetUrl"), &mut errors);
    let reference = secret_ref("secretRef", obj.get("secretRef"), &mut errors);
    input::check_keys(
        obj,
        &["name", "eventTypes", "targetUrl", "secretRef"],
        &mut errors,
    );
    if errors.is_empty() {
        Ok(json!({"name":name,"eventTypes":types,"targetUrl":target,"secretRef":reference}))
    } else {
        Err(input::invalid(errors))
    }
}

pub(super) fn redelivery(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let event = string("eventId", obj.get("eventId"), &mut errors);
    if event.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue("eventId", "Invalid UUID"));
    }
    input::check_keys(obj, &["eventId"], &mut errors);
    if errors.is_empty() {
        Ok(json!({"eventId":event}))
    } else {
        Err(input::invalid(errors))
    }
}

pub(super) fn target(value: &str, allow_loopback: bool) -> Result<(), Problem> {
    let url = Url::parse(value).map_err(|_| Problem::Internal)?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if url.scheme() != "https" && !local {
        return Err(Problem::InvalidInput(
            "Event targets must use https.",
            json!([issue("targetUrl", "must be https")]),
        ));
    }
    if local && !allow_loopback {
        return Err(Problem::InvalidInput(
            "Loopback event targets are disabled on this deployment.",
            json!([issue(
                "targetUrl",
                "loopback targets are disabled (ALLOW_LOOPBACK_INTEGRATION_TARGETS)"
            )]),
        ));
    }
    Ok(())
}
