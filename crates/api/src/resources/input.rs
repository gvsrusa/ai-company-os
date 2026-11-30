use super::Resource;
use crate::request::JsonBody;
use crate::{
    http::Problem,
    tenants::{issue, type_name},
};
use axum::extract::Request;
use serde_json::{Map, Value, json};

pub(super) fn fields(
    resource: Resource,
    input: Option<&Value>,
    creating: bool,
) -> Result<Map<String, Value>, Problem> {
    let invalid = |errors| Problem::InvalidInput("Request validation failed", Value::Array(errors));
    let obj = input.and_then(Value::as_object).ok_or_else(|| {
        invalid(vec![issue(
            "(body)",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(input)
            ),
        )])
    })?;
    let fields: &[&str] = match (resource, creating) {
        (Resource::Company, true) => &["slug", "name", "status"],
        (Resource::Company, false) => &["name", "status"],
        (Resource::Project, true) => &[
            "slug",
            "name",
            "description",
            "status",
            "objectiveId",
            "onlyIfFirst",
        ],
        (Resource::Project, false) => &["name", "description", "status", "objectiveId"],
    };
    let statuses = match resource {
        Resource::Company => ["draft", "active", "paused", "archived"],
        Resource::Project => ["planned", "active", "paused", "archived"],
    };
    let mut errors = Vec::new();
    let mut out = Map::new();
    for &field in fields {
        let Some(value) = obj.get(field) else {
            if creating {
                let default = match field {
                    "slug" | "name" => {
                        errors.push(issue(
                            field,
                            "Invalid input: expected string, received undefined",
                        ));
                        None
                    }
                    "description" => Some(json!("")),
                    "status" => Some(json!("active")),
                    "objectiveId" => Some(Value::Null),
                    _ => None,
                };
                if let Some(v) = default {
                    out.insert(field.to_owned(), v);
                }
            }
            continue;
        };
        if field == "onlyIfFirst" {
            if !value.is_boolean() {
                errors.push(issue(
                    field,
                    &format!(
                        "Invalid input: expected boolean, received {}",
                        type_name(Some(value))
                    ),
                ));
            } else {
                out.insert(field.into(), value.clone());
            }
            continue;
        }
        if field == "objectiveId" && value.is_null() {
            out.insert(field.into(), Value::Null);
            continue;
        }
        if field == "status" && !value.as_str().is_some_and(|v| statuses.contains(&v)) {
            errors.push(issue(
                field,
                &format!(
                    "Invalid option: expected one of {}",
                    statuses
                        .iter()
                        .map(|s| json!(s).to_string())
                        .collect::<Vec<_>>()
                        .join("|")
                ),
            ));
            continue;
        }
        let Some(s) = value.as_str() else {
            errors.push(issue(
                field,
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(Some(value))
                ),
            ));
            continue;
        };
        let text = match field {
            "slug" => {
                check_slug(s, &mut errors);
                s
            }
            "name" | "description" => {
                let text = s.trim_matches(|c: char| {
                    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
                });
                let limit = if field == "name" { 200 } else { 2000 };
                if field == "name" && text.is_empty() {
                    errors.push(issue(
                        field,
                        "Too small: expected string to have >=1 characters",
                    ));
                }
                if text.chars().count() > limit {
                    errors.push(issue(
                        field,
                        &format!("Too big: expected string to have <={limit} characters"),
                    ));
                }
                text
            }
            "objectiveId" if !super::valid_dto_uuid(s) => {
                errors.push(issue(field, "Invalid UUID"));
                s
            }
            _ => s,
        };
        out.insert(field.to_owned(), Value::String(text.to_owned()));
    }
    let extras: Vec<_> = obj
        .keys()
        .filter(|k| !fields.contains(&k.as_str()))
        .map(|k| json!(k).to_string())
        .collect();
    if !extras.is_empty() {
        let label = if extras.len() == 1 { "key" } else { "keys" };
        errors.push(issue(
            "(body)",
            &format!("Unrecognized {label}: {}", extras.join(", ")),
        ));
    }
    if !creating && !fields.iter().any(|field| obj.contains_key(*field)) {
        errors.push(issue(
            "(body)",
            &format!("at least one of {} is required", fields.join(", ")),
        ));
    }
    if errors.is_empty() {
        Ok(out)
    } else {
        Err(invalid(errors))
    }
}

pub(super) fn invalid(errors: Vec<Value>) -> Problem {
    Problem::InvalidInput("Request validation failed", Value::Array(errors))
}
pub(super) fn object(req: &Request) -> Result<&Map<String, Value>, Problem> {
    let value = req.extensions().get::<JsonBody>().map(|v| &v.0);
    value.and_then(Value::as_object).ok_or_else(|| {
        invalid(vec![issue(
            "(body)",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(value)
            ),
        )])
    })
}
pub(super) fn check_keys(obj: &Map<String, Value>, keys: &[&str], errors: &mut Vec<Value>) {
    let extra: Vec<_> = obj
        .keys()
        .filter(|k| !keys.contains(&k.as_str()))
        .map(|k| json!(k).to_string())
        .collect();
    if !extra.is_empty() {
        let label = if extra.len() == 1 { "key" } else { "keys" };
        errors.push(issue(
            "(body)",
            &format!("Unrecognized {label}: {}", extra.join(", ")),
        ));
    }
}
pub(super) fn js_whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

pub(super) fn text<'a>(
    v: Option<&'a Value>,
    field: &str,
    min: usize,
    max: usize,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    let Some(s) = v.and_then(Value::as_str) else {
        errors.push(issue(
            field,
            &format!("Invalid input: expected string, received {}", type_name(v)),
        ));
        return None;
    };
    let s = s.trim_matches(js_whitespace);
    let len = s.encode_utf16().count();
    if len < min {
        errors.push(issue(
            field,
            &format!("Too small: expected string to have >={min} characters"),
        ));
    }
    if len > max {
        errors.push(issue(
            field,
            &format!("Too big: expected string to have <={max} characters"),
        ));
    }
    Some(s)
}

pub(super) fn check_slug(s: &str, errors: &mut Vec<Value>) {
    if !(3..=63).contains(&s.len())
        || s.starts_with('-')
        || !s
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        errors.push(issue(
            "slug",
            "must be 3-63 chars: lowercase letters, digits, hyphen; not starting with hyphen",
        ));
    }
}

/// Match the integer and range checks used by the existing Zod request schemas.
pub(super) fn bounded_integer(
    obj: &Map<String, Value>,
    field: &str,
    default: i32,
    min: i32,
    max: i32,
    errors: &mut Vec<Value>,
) -> i32 {
    let Some(value) = obj.get(field) else {
        return default;
    };
    let Some(number) = value.as_f64() else {
        errors.push(issue(
            field,
            &format!(
                "Invalid input: expected number, received {}",
                type_name(Some(value))
            ),
        ));
        return default;
    };
    if number.fract() != 0.0 {
        errors.push(issue(field, "Invalid input: expected int, received number"));
        return default;
    }
    if number.abs() > 9007199254740991.0 {
        errors.push(issue(
            field,
            if number.is_sign_negative() {
                "Too small: expected int to be >=-9007199254740991"
            } else {
                "Too big: expected int to be <=9007199254740991"
            },
        ));
    }
    if number < f64::from(min) {
        errors.push(issue(
            field,
            &format!("Too small: expected number to be >={min}"),
        ));
    } else if number > f64::from(max) {
        errors.push(issue(
            field,
            &format!("Too big: expected number to be <={max}"),
        ));
    }
    number as i32
}

pub(super) fn required_boolean(req: &Request, key: &str) -> Result<bool, Problem> {
    let obj = object(req)?;
    let mut errors = vec![];
    let field = obj.get(key);
    let required = field.and_then(Value::as_bool);
    if required.is_none() {
        errors.push(issue(
            key,
            &format!(
                "Invalid input: expected boolean, received {}",
                type_name(field)
            ),
        ));
    }
    check_keys(obj, &[key], &mut errors);
    if !errors.is_empty() {
        return Err(invalid(errors));
    }
    required.ok_or(Problem::Internal)
}

pub(super) fn choice(key: &str, v: Option<&Value>, options: &[&str], errors: &mut Vec<Value>) {
    if !v
        .and_then(Value::as_str)
        .is_some_and(|s| options.contains(&s))
    {
        let choices = options
            .iter()
            .map(|s| json!(s).to_string())
            .collect::<Vec<_>>()
            .join("|");
        errors.push(issue(
            key,
            &format!("Invalid option: expected one of {choices}"),
        ));
    }
}

pub(super) fn iso_date(s: &str) -> bool {
    s.len() == 10
        && s.bytes().enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        })
        && chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok()
}

pub(super) fn content_digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|h| {
        h.len() == 64
            && h.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}

pub(super) fn positive_integer(
    revision: Option<&Value>,
    field: &str,
    errors: &mut Vec<Value>,
) -> Option<i64> {
    integer_at_least(
        revision,
        field,
        1,
        "Too small: expected number to be >0",
        errors,
    )
}

pub(super) fn integer_at_least(
    revision: Option<&Value>,
    field: &str,
    min: i32,
    too_small: &str,
    errors: &mut Vec<Value>,
) -> Option<i64> {
    match revision.and_then(Value::as_f64) {
        None => errors.push(issue(
            field,
            &format!(
                "Invalid input: expected number, received {}",
                type_name(revision)
            ),
        )),
        Some(n) if n.fract() != 0.0 => {
            errors.push(issue(field, "Invalid input: expected int, received number"))
        }
        Some(n) => {
            if n.abs() > 9_007_199_254_740_991.0 {
                errors.push(issue(
                    field,
                    if n < 0.0 {
                        "Too small: expected int to be >=-9007199254740991"
                    } else {
                        "Too big: expected int to be <=9007199254740991"
                    },
                ))
            }
            if n < f64::from(min) {
                errors.push(issue(field, too_small))
            }
        }
    }
    revision
        .and_then(Value::as_f64)
        .filter(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
        .map(|n| n as i64)
}
