use super::super::input;
use crate::{
    http::Problem,
    tenants::{issue, type_name},
};
use chrono::{DateTime, Utc};
use serde_json::{Map, Value};
use std::collections::HashSet;

const KINDS: &[&str] = &[
    "approval",
    "task_review",
    "failed_run",
    "blocked_task",
    "verification_due",
    "staging_invalidated",
    "migration_ready",
    "plan_ready",
    "plan_failed",
    "rework_requested",
    "capability_question",
    "run_outcome_unknown",
    "tracker_conflict",
    "review_question",
    "review_answer",
    "review_returned",
    "knowledge_reopened",
];

pub(super) fn label<'a>(v: Option<&'a Value>, errors: &mut Vec<Value>) -> Option<&'a str> {
    if v.is_some_and(Value::is_null) {
        return None;
    }
    let s = input::text(v, "label", 1, 60, errors)?;
    if s.chars().any(char::is_control) {
        errors.push(issue("label", "must not contain control characters"));
    }
    Some(s)
}

fn string<'a>(v: Option<&'a Value>, path: &str, errors: &mut Vec<Value>) -> Option<&'a str> {
    let text = v.and_then(Value::as_str);
    if text.is_none() {
        errors.push(issue(
            path,
            &format!("Invalid input: expected string, received {}", type_name(v)),
        ));
    }
    text
}

fn key<'a>(v: Option<&'a Value>, path: &str, bytes: usize, errors: &mut Vec<Value>) -> &'a str {
    let Some(s) = string(v, path, errors) else {
        return "";
    };
    let bare = s.trim_end_matches('=');
    if s.encode_utf16().count() > 100 {
        errors.push(issue(
            path,
            "Too big: expected string to have <=100 characters",
        ));
    }
    if bare.is_empty()
        || s.len() - bare.len() > 2
        || !bare
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        errors.push(issue(path, "must be base64url"));
    }
    if bare.encode_utf16().count() != (bytes * 4).div_ceil(3)
        || (bytes == 65 && !bare.starts_with('B'))
    {
        errors.push(issue(path, &format!("must encode {bytes} bytes")));
    }
    s
}

pub(super) struct Subscription<'a> {
    pub endpoint: &'a str,
    pub point: &'a str,
    pub auth: &'a str,
    pub kinds: Vec<&'a str>,
    pub label: Option<&'a str>,
    pub set_label: bool,
}
pub(super) fn subscription(obj: &Map<String, Value>) -> Result<Subscription<'_>, Problem> {
    let mut errors = vec![];
    let endpoint = string(obj.get("endpoint"), "endpoint", &mut errors);
    if let Some(s) = endpoint {
        let len = s.encode_utf16().count();
        if len < 12 {
            errors.push(issue(
                "endpoint",
                "Too small: expected string to have >=12 characters",
            ));
        }
        if len > 1024 {
            errors.push(issue(
                "endpoint",
                "Too big: expected string to have <=1024 characters",
            ));
        }
        if !url::Url::parse(s).is_ok_and(|u| {
            u.scheme() == "https"
                && u.username().is_empty()
                && u.password().is_none()
                && u.fragment().unwrap_or("").is_empty()
                && u.has_host()
        }) {
            errors.push(issue(
                "endpoint",
                "must be an https URL without credentials or fragment",
            ));
        }
    }
    let (point, auth) = if let Some(keys) = obj.get("keys").and_then(Value::as_object) {
        let point = key(keys.get("p256dh"), "keys.p256dh", 65, &mut errors);
        let auth = key(keys.get("auth"), "keys.auth", 16, &mut errors);
        let mut extras = vec![];
        input::check_keys(keys, &["p256dh", "auth"], &mut extras);
        for mut e in extras {
            e["path"] = "keys".into();
            errors.push(e);
        }
        (point, auth)
    } else {
        errors.push(issue(
            "keys",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(obj.get("keys"))
            ),
        ));
        ("", "")
    };
    let mut kinds = vec![];
    if let Some(list) = obj.get("kinds").and_then(Value::as_array) {
        for (i, item) in list.iter().enumerate() {
            if let Some(kind) = item.as_str().filter(|k| KINDS.contains(k)) {
                kinds.push(kind);
            } else {
                errors.push(issue(
                    &format!("kinds.{i}"),
                    &format!(
                        "Invalid option: expected one of {}",
                        KINDS
                            .iter()
                            .map(|s| format!("\"{s}\""))
                            .collect::<Vec<_>>()
                            .join("|")
                    ),
                ));
            }
        }
        if list.is_empty() {
            errors.push(issue(
                "kinds",
                "Too small: expected array to have >=1 items",
            ));
        }
        if list.len() > KINDS.len() {
            errors.push(issue("kinds", "Too big: expected array to have <=17 items"));
        }
        if kinds.len() == list.len() && kinds.iter().collect::<HashSet<_>>().len() != kinds.len() {
            errors.push(issue("kinds", "kinds must not repeat"));
        }
    } else {
        errors.push(issue(
            "kinds",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(obj.get("kinds"))
            ),
        ));
    }
    let set_label = obj.contains_key("label");
    let label = if set_label {
        label(obj.get("label"), &mut errors)
    } else {
        None
    };
    input::check_keys(obj, &["endpoint", "keys", "kinds", "label"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Subscription {
        endpoint: endpoint.unwrap_or_default(),
        point,
        auth,
        kinds,
        label,
        set_label,
    })
}

pub(super) fn pause(obj: &Map<String, Value>) -> Result<DateTime<Utc>, Problem> {
    let mut errors = vec![];
    let time = string(obj.get("until"), "until", &mut errors).and_then(|s| {
        let instant = aicos_stop_reports::report_timestamp_millis(s)
            .and_then(DateTime::from_timestamp_millis);
        if instant.is_none() {
            errors.push(issue("until", "Invalid ISO datetime"));
        }
        instant
    });
    input::check_keys(obj, &["until"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let time = time.ok_or(Problem::Internal)?;
    let now = Utc::now().timestamp_millis();
    if time.timestamp_millis() <= now + 60_000 {
        return Err(Problem::InvalidInput(
            "Choose a pause end in the future.",
            serde_json::json!([issue("until", "must be at least a minute from now")]),
        ));
    }
    if time.timestamp_millis() > now + 30 * 86_400_000i64 {
        return Err(Problem::InvalidInput(
            "A browser can be paused for at most 30 days.",
            serde_json::json!([issue("until", "must be within 30 days")]),
        ));
    }
    Ok(time)
}
