use super::*;
use crate::tenants::type_name;
use serde_json::Map;

fn string<'a>(value: Option<&'a Value>, key: &str, errors: &mut Vec<Value>) -> Option<&'a str> {
    let s = value.and_then(Value::as_str);
    if s.is_none() {
        errors.push(issue(
            key,
            &format!(
                "Invalid input: expected string, received {}",
                type_name(value)
            ),
        ));
    }
    s
}
fn uuid(value: Option<&Value>, field: &str, errors: &mut Vec<Value>) {
    if string(value, field, errors).is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue(field, "Invalid UUID"));
    }
}
fn source(value: &Value, errors: &mut Vec<Value>) {
    let Some(obj) = value.as_object() else {
        errors.push(issue(
            "startFrom",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(Some(value))
            ),
        ));
        return;
    };
    uuid(obj.get("runId"), "startFrom.runId", errors);
    let seq = obj.get("terminalSeq");
    let field = "startFrom.terminalSeq";
    match seq.and_then(Value::as_f64) {
        None => errors.push(issue(
            field,
            &format!(
                "Invalid input: expected number, received {}",
                type_name(seq)
            ),
        )),
        Some(n) if n.fract() != 0.0 => {
            errors.push(issue(field, "Invalid input: expected int, received number"))
        }
        Some(n) => {
            if n.abs() > 9007199254740991.0 {
                errors.push(issue(
                    field,
                    if n < 0.0 {
                        "Too small: expected int to be >=-9007199254740991"
                    } else {
                        "Too big: expected int to be <=9007199254740991"
                    },
                ));
            }
            if n < 0.0 {
                errors.push(issue(field, "Too small: expected number to be >=0"));
            }
        }
    }
    if string(
        obj.get("manifestDigest"),
        "startFrom.manifestDigest",
        errors,
    )
    .is_some_and(|s| !input::content_digest(s))
    {
        errors.push(issue(
            "startFrom.manifestDigest",
            "Invalid string: must match pattern /^sha256:[0-9a-f]{64}$/",
        ));
    }
    let mut extras = vec![];
    input::check_keys(
        obj,
        &["runId", "terminalSeq", "manifestDigest"],
        &mut extras,
    );
    for mut e in extras {
        e["path"] = json!("startFrom");
        errors.push(e);
    }
}
fn optional_bool(obj: &Map<String, Value>, key: &str, errors: &mut Vec<Value>) {
    if let Some(v) = obj.get(key).filter(|v| !v.is_boolean()) {
        errors.push(issue(
            key,
            &format!(
                "Invalid input: expected boolean, received {}",
                type_name(Some(v))
            ),
        ));
    }
}
pub(in crate::resources::tasks) fn run_start(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    uuid(obj.get("agentId"), "agentId", &mut errors);
    if let Some(v) = obj.get("expectedRepositoryId").filter(|v| !v.is_null()) {
        uuid(Some(v), "expectedRepositoryId", &mut errors);
    }
    for field in [
        "testRepair",
        "publishOnlyIfGreen",
        "repositoryChangeRequired",
    ] {
        optional_bool(obj, field, &mut errors);
    }
    if let Some(v) = obj.get("baselineCheckId") {
        uuid(Some(v), "baselineCheckId", &mut errors);
    }
    if let Some(v) = obj.get("startFrom") {
        source(v, &mut errors);
    }
    if let Some(v) = obj.get("mandateId") {
        uuid(Some(v), "mandateId", &mut errors);
    }
    input::check_keys(
        obj,
        &[
            "agentId",
            "mandateId",
            "expectedRepositoryId",
            "testRepair",
            "publishOnlyIfGreen",
            "repositoryChangeRequired",
            "baselineCheckId",
            "startFrom",
        ],
        &mut errors,
    );
    if errors.is_empty() {
        Ok(Value::Object(obj.clone()))
    } else {
        Err(input::invalid(errors))
    }
}
pub(super) fn parse(
    req: &Request,
    renew: bool,
) -> Result<(Value, chrono::DateTime<chrono::Utc>), Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let (id, keys): (_, &[_]) = if renew {
        ("intentId", &["intentId", "expiresAt"])
    } else {
        (
            "agentId",
            &[
                "agentId",
                "expiresAt",
                "testRepair",
                "startFrom",
                "publishOnlyIfGreen",
                "repositoryChangeRequired",
                "replacesIntentId",
            ],
        )
    };
    uuid(obj.get(id), id, &mut errors);
    let expiry = string(obj.get("expiresAt"), "expiresAt", &mut errors).and_then(|s| {
        let t = aicos_stop_reports::report_timestamp_millis(s)
            .and_then(chrono::DateTime::from_timestamp_millis);
        if t.is_none() {
            errors.push(issue("expiresAt", "Invalid ISO datetime"));
        }
        t
    });
    if !renew {
        optional_bool(obj, "testRepair", &mut errors);
        if let Some(v) = obj.get("startFrom") {
            source(v, &mut errors);
        }
        optional_bool(obj, "publishOnlyIfGreen", &mut errors);
        optional_bool(obj, "repositoryChangeRequired", &mut errors);
        if let Some(v) = obj.get("replacesIntentId").filter(|v| !v.is_null()) {
            uuid(Some(v), "replacesIntentId", &mut errors);
        }
    }
    input::check_keys(obj, keys, &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok((Value::Object(obj.clone()), expiry.ok_or(Problem::Internal)?))
}
