use super::*;
use crate::resources::{integration_input, valid_dto_uuid};
use serde_json::Map;

fn choice<'a>(
    obj: &'a Map<String, Value>,
    field: &str,
    options: &[&str],
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    let value = obj.get(field).and_then(Value::as_str);
    if !value.is_some_and(|s| options.contains(&s)) {
        let options = options
            .iter()
            .map(|v| json!(v).to_string())
            .collect::<Vec<_>>()
            .join("|");
        errors.push(issue(
            field,
            &format!("Invalid option: expected one of {options}"),
        ));
    }
    value
}
fn printable(s: &str) -> bool {
    !s.chars()
        .any(|c| input::js_whitespace(c) || c < ' ' || c == '\u{7f}')
}
fn max(s: &str, field: &str, n: usize, errors: &mut Vec<Value>) {
    if s.chars().count() > n {
        errors.push(issue(
            field,
            &format!("Too big: expected string to have <={n} characters"),
        ));
    }
}
fn url(value: &Value, errors: &mut Vec<Value>) -> Option<String> {
    let raw = integration_input::string("url", Some(value), errors)?;
    let trimmed = raw.trim_matches(input::js_whitespace);
    let parsed = url::Url::parse(trimmed);
    let valid = trimmed
        .split_once("://")
        .is_some_and(|(p, _)| p.eq_ignore_ascii_case("http") || p.eq_ignore_ascii_case("https"))
        && parsed.is_ok_and(|url| matches!(url.scheme(), "http" | "https"));
    let cleaned = if valid {
        trimmed.replace(['\t', '\r', '\n'], "")
    } else {
        errors.push(issue("url", "Invalid URL"));
        raw.to_owned()
    };
    max(&cleaned, "url", 500, errors);
    if !printable(&cleaned) {
        errors.push(issue(
            "url",
            "must not contain whitespace or control characters",
        ));
    }
    Some(cleaned)
}

pub(super) fn parse(obj: &Map<String, Value>, webhook: bool) -> Result<Value, Problem> {
    let mut errors = Vec::new();
    let kind = choice(
        obj,
        "kind",
        &["incident", "alert", "vulnerability", "test_failure"],
        &mut errors,
    );
    let severity = choice(
        obj,
        "severity",
        &["critical", "high", "medium", "low", "info"],
        &mut errors,
    );
    let title = input::text(obj.get("title"), "title", 1, 300, &mut errors);
    let details = obj.get("details").map_or(Some(""), |v| {
        integration_input::string("details", Some(v), &mut errors)
    });
    if let Some(s) = details {
        max(s, "details", 10_000, &mut errors);
    }
    let mut out = json!({"kind":kind,"severity":severity,"title":title,"details":details});
    if webhook || obj.contains_key("externalId") {
        let external = input::text(obj.get("externalId"), "externalId", 1, 200, &mut errors);
        if external.is_some_and(|s| !printable(s)) {
            errors.push(issue(
                "externalId",
                "must not contain whitespace or control characters",
            ));
        }
        out["externalId"] = json!(external);
    }
    if let Some(v) = obj.get("applicationId") {
        let application = integration_input::string("applicationId", Some(v), &mut errors);
        if application.is_some_and(|s| !valid_dto_uuid(s)) {
            errors.push(issue("applicationId", "Invalid UUID"));
        }
        out["applicationId"] = json!(application);
    }
    if obj.contains_key("environment") {
        out["environment"] = json!(choice(
            obj,
            "environment",
            &["development", "staging", "production"],
            &mut errors
        ));
    }
    if let Some(v) = obj.get("url") {
        out["url"] = json!(url(v, &mut errors));
    }
    input::check_keys(
        obj,
        &[
            "kind",
            "severity",
            "title",
            "details",
            "externalId",
            "applicationId",
            "environment",
            "url",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(out)
}
