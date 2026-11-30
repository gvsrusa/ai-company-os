use super::js_number;
use crate::tenants::issue;
use serde_json::{Map, Value, json};

pub(super) fn fields(raw: &str) -> Map<String, Value> {
    let mut fields = Map::new();
    for (name, value) in url::form_urlencoded::parse(raw.as_bytes()) {
        if fields.contains_key(name.as_ref()) {
            fields.insert(name.into_owned(), Value::Null);
        } else {
            fields.insert(name.into_owned(), json!(value));
        }
    }
    fields
}

pub(super) fn integer(
    fields: &Map<String, Value>,
    field: &str,
    default: i64,
    min: i64,
    max: Option<i64>,
    errors: &mut Vec<Value>,
) -> i64 {
    let Some(raw) = fields.get(field) else {
        return default;
    };
    let n = match raw
        .as_str()
        .map(|s| s.trim_matches(super::input::js_whitespace))
    {
        Some("") => 0.0,
        Some(s) => js_number(s),
        None => f64::NAN,
    };
    if n.is_nan() {
        errors.push(issue(field, "Invalid input: expected number, received NaN"));
    } else if !n.is_finite() {
        errors.push(issue(
            field,
            "Invalid input: expected number, received number",
        ));
    } else if n.fract() != 0.0 {
        errors.push(issue(field, "Invalid input: expected int, received number"));
    } else {
        if n.abs() > 9_007_199_254_740_991.0 {
            errors.push(issue(
                field,
                if n < 0.0 {
                    "Too small: expected int to be >=-9007199254740991"
                } else {
                    "Too big: expected int to be <=9007199254740991"
                },
            ));
        }
        if n < min as f64 {
            errors.push(issue(
                field,
                &format!("Too small: expected number to be >={min}"),
            ));
        }
        if let Some(max) = max
            && n > max as f64
        {
            errors.push(issue(
                field,
                &format!("Too big: expected number to be <={max}"),
            ));
        }
    }
    n as i64
}
