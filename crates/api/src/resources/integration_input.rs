use crate::tenants::{issue, type_name};
use serde_json::Value;
use url::Url;

pub(super) fn string<'a>(
    field: &str,
    value: Option<&'a Value>,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    if let Some(s) = value.and_then(Value::as_str) {
        return Some(s);
    }
    errors.push(issue(
        field,
        &format!(
            "Invalid input: expected string, received {}",
            type_name(value)
        ),
    ));
    None
}

pub(super) fn uuid<'a>(
    path: &str,
    value: Option<&'a Value>,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    let raw = string(path, value, errors)?;
    if !super::valid_dto_uuid(raw) {
        errors.push(crate::tenants::issue(path, "Invalid UUID"));
    }
    Some(raw)
}

pub(super) fn http_url<'a>(
    field: &str,
    value: Option<&'a Value>,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    let target = string(field, value, errors);
    if let Some(s) = target {
        if s.chars().count() > 500 {
            errors.push(issue(
                field,
                "Too big: expected string to have <=500 characters",
            ));
        }
        if !Url::parse(s).is_ok_and(|u| {
            matches!(u.scheme(), "https" | "http")
                && u.username().is_empty()
                && u.password().is_none_or(str::is_empty)
                && u.query().is_none_or(str::is_empty)
                && u.fragment().is_none_or(str::is_empty)
        }) {
            errors.push(issue(
                field,
                "must be an http(s) URL without credentials, query or fragment",
            ));
        }
    }
    target
}

pub(super) fn secret_ref<'a>(
    field: &str,
    value: Option<&'a Value>,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    let reference = string(field, value, errors);
    if let Some(r) = reference
        && !r
            .split_once(':')
            .is_some_and(|(scheme, n)| matches!(scheme, "env" | "vault") && valid_secret_name(n))
    {
        errors.push(issue(
            field,
            "must be a secret reference like env:GITHUB_TOKEN or vault:GITHUB_TOKEN",
        ));
    }
    reference
}

pub(super) fn valid_secret_name(n: &str) -> bool {
    (3..=64).contains(&n.len())
        && n.as_bytes()[0].is_ascii_uppercase()
        && n.bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
}
