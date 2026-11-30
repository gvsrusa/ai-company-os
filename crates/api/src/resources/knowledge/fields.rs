use super::*;
use crate::resources::{input, integration_input::string};
use serde_json::Map;
pub(super) const KINDS: &[&str] = &["fact", "decision", "summary", "inference"];
pub(super) const SCOPES: &[&str] = &["company", "project", "agent", "application"];
const SOURCES: &[&str] = &[
    "human",
    "document",
    "repository",
    "api_spec",
    "run_output",
    "task_completion",
];
const CLASSES: &[&str] = &["public", "internal", "confidential", "restricted"];
pub(super) const FACT: &str =
    "A fact needs a source URI or an authoritative source (document, repository or API spec).";
pub(super) fn sourced(kind: &Value, source: &Value, uri: &Value) -> bool {
    kind != "fact"
        || uri.as_str().is_some_and(|s| !s.is_empty())
        || matches!(
            source.as_str(),
            Some("document" | "repository" | "api_spec")
        )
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
pub(super) fn write_fields(req: &Request, create: bool) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut keys = Vec::new();
    if create {
        keys.extend(["scopeType", "scopeId"]);
    }
    keys.extend([
        "kind",
        "title",
        "body",
        "sourceType",
        "sourceUri",
        "sourceRevision",
        "capturedAt",
        "validUntil",
        "classification",
    ]);
    let mut out = Map::new();
    let mut errors = vec![];
    for &key in &keys {
        let field = obj.get(key);
        if field.is_none() {
            if !create {
                continue;
            }
            let default = match key {
                "scopeType" => json!("company"),
                "sourceType" => json!("human"),
                "classification" => json!("internal"),
                "sourceUri" | "sourceRevision" | "validUntil" => Value::Null,
                "scopeId" | "capturedAt" => continue,
                _ => {
                    if key == "kind" {
                        choice(key, None, KINDS, &mut errors)
                    } else {
                        string(key, None, &mut errors);
                    }
                    continue;
                }
            };
            out.insert(key.to_owned(), default);
            continue;
        }
        let mut v = field.cloned().ok_or(Problem::Internal)?;
        match key {
            "scopeType" => choice(key, field, SCOPES, &mut errors),
            "scopeId" => {
                if string(key, field, &mut errors).is_some_and(|s| !valid_dto_uuid(s)) {
                    errors.push(issue(key, "Invalid UUID"));
                }
            }
            "kind" => choice(key, field, KINDS, &mut errors),
            "sourceType" => choice(key, field, SOURCES, &mut errors),
            "classification" => choice(key, field, CLASSES, &mut errors),
            "sourceUri" | "validUntil" | "sourceRevision" if v.is_null() => {}
            "title" | "body" | "sourceRevision" => {
                if let Some(s) = input::text(
                    field,
                    key,
                    1,
                    match key {
                        "title" => 300,
                        "sourceRevision" => 200,
                        _ => usize::MAX,
                    },
                    &mut errors,
                ) {
                    if key == "body" && s.len() > 51_200 {
                        errors.push(issue(key, "must be at most 50 KB"))
                    }
                    v = json!(s);
                }
            }
            "sourceUri" => {
                if let Some(s) = string(key, field, &mut errors) {
                    let s = s.trim_matches(input::js_whitespace);
                    if !url::Url::parse(s).is_ok_and(|u| matches!(u.scheme(), "http" | "https")) {
                        errors.push(issue(key, "Invalid URL"))
                    }
                    if s.encode_utf16().count() > 2000 {
                        errors.push(issue(
                            key,
                            "Too big: expected string to have <=2000 characters",
                        ))
                    }
                    v = json!(s);
                }
            }
            "capturedAt" | "validUntil" => {
                if string(key, field, &mut errors)
                    .is_some_and(|s| aicos_stop_reports::report_timestamp_millis(s).is_none())
                {
                    errors.push(issue(key, "Invalid ISO datetime"))
                }
            }
            _ => return Err(Problem::Internal),
        }
        out.insert(key.to_owned(), v);
    }
    input::check_keys(obj, &keys, &mut errors);
    let out = Value::Object(out);
    if errors.iter().all(|e| {
        !e["message"].as_str().is_some_and(|s| {
            s.starts_with("Invalid input:")
                || s.starts_with("Invalid option:")
                || s.starts_with("Unrecognized ")
        })
    }) {
        if create {
            if !sourced(&out["kind"], &out["sourceType"], &out["sourceUri"]) {
                errors.push(issue("sourceUri", FACT))
            }
            if out["scopeType"] != "company" && out.get("scopeId").is_none() {
                errors.push(issue(
                    "scopeId",
                    "scopeId is required for project, agent and application scope",
                ))
            }
        } else if obj.is_empty() {
            errors.push(issue("(body)", "at least one field is required"))
        }
    }
    if errors.is_empty() {
        Ok(out)
    } else {
        Err(input::invalid(errors))
    }
}
