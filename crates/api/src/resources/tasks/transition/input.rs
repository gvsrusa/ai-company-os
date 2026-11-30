use super::*;
use crate::resources::input as fields;
use crate::tenants::type_name;
use serde_json::Map;

fn nested<'a>(v: &'a Value, path: &str, errors: &mut Vec<Value>) -> Option<&'a Map<String, Value>> {
    if !v.is_object() {
        errors.push(issue(
            path,
            &format!(
                "Invalid input: expected object, received {}",
                type_name(Some(v))
            ),
        ));
    }
    v.as_object()
}
fn keys(obj: &Map<String, Value>, allowed: &[&str], path: &str, errors: &mut Vec<Value>) {
    let mut extra = Vec::new();
    fields::check_keys(obj, allowed, &mut extra);
    for mut e in extra {
        e["path"] = json!(path);
        errors.push(e);
    }
}
fn array<'a>(
    v: Option<&'a Value>,
    path: &str,
    max: usize,
    errors: &mut Vec<Value>,
) -> Option<&'a [Value]> {
    let Some(a) = v.and_then(Value::as_array) else {
        errors.push(issue(
            path,
            &format!("Invalid input: expected array, received {}", type_name(v)),
        ));
        return None;
    };
    if a.len() > max {
        errors.push(issue(
            path,
            &format!("Too big: expected array to have <={max} items"),
        ));
    }
    Some(a)
}
fn uuids(v: Option<&Value>, path: &str, errors: &mut Vec<Value>) {
    if let Some(a) = array(v, path, 20, errors) {
        for (i, v) in a.iter().enumerate() {
            integration_input::uuid(&format!("{path}.{i}"), Some(v), errors);
        }
    }
}
fn hex(v: Option<&Value>, path: &str, prefix: &str, len: usize, errors: &mut Vec<Value>) {
    if let Some(s) = integration_input::string(path, v, errors)
        && !s.strip_prefix(prefix).is_some_and(|s| {
            s.len() == len
                && s.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
    {
        errors.push(issue(
            path,
            &format!("Invalid string: must match pattern /^{prefix}[0-9a-f]{{{len}}}$/"),
        ));
    }
}
fn pull(v: &Value, key: &str, observation: bool, errors: &mut Vec<Value>) {
    let Some(m) = nested(v, key, errors) else {
        return;
    };
    integration_input::uuid(
        &format!("{key}.pullRequestId"),
        m.get("pullRequestId"),
        errors,
    );
    hex(m.get("headSha"), &format!("{key}.headSha"), "", 40, errors);
    if observation {
        hex(
            m.get("checksObservationSha256"),
            &format!("{key}.checksObservationSha256"),
            "sha256:",
            64,
            errors,
        );
    }
    keys(
        m,
        if observation {
            &["pullRequestId", "headSha", "checksObservationSha256"]
        } else {
            &["pullRequestId", "headSha"]
        },
        key,
        errors,
    );
}
fn assessments(v: &Value, errors: &mut Vec<Value>) {
    let Some(a) = array(Some(v), "criterionAssessments", 100, errors) else {
        return;
    };
    for (i, v) in a.iter().enumerate() {
        let path = format!("criterionAssessments.{i}");
        let Some(m) = nested(v, &path, errors) else {
            continue;
        };
        let mut local = Vec::new();
        if !m.contains_key("position") {
            local.push(issue(
                "position",
                "Invalid input: expected number, received undefined",
            ));
        } else {
            fields::bounded_integer(m, "position", 0, 0, 99, &mut local);
        }
        if let Some(criterion) =
            integration_input::string("criterion", m.get("criterion"), &mut local)
        {
            if criterion.is_empty() {
                local.push(issue(
                    "criterion",
                    "Too small: expected string to have >=1 characters",
                ));
            }
            if criterion.encode_utf16().count() > 2000 {
                local.push(issue(
                    "criterion",
                    "Too big: expected string to have <=2000 characters",
                ));
            }
        }
        fields::choice(
            "assessment",
            m.get("assessment"),
            &["supported", "unassessed"],
            &mut local,
        );
        if m.contains_key("evidenceIds") {
            uuids(m.get("evidenceIds"), "evidenceIds", &mut local);
        }
        for mut error in local {
            error["path"] = json!(format!("{path}.{}", error["path"].as_str().unwrap_or("")));
            errors.push(error);
        }
        keys(
            m,
            &["position", "criterion", "assessment", "evidenceIds"],
            &path,
            errors,
        );
    }
}
fn knowledge(v: &Value, errors: &mut Vec<Value>) {
    let path = "reviewedKnowledge";
    let Some(m) = nested(v, path, errors) else {
        return;
    };
    match v["basis"].as_str() {
        Some("run") => {
            integration_input::uuid("reviewedKnowledge.runId", m.get("runId"), errors);
            if let Some(a) = array(
                m.get("correctionKeys"),
                "reviewedKnowledge.correctionKeys",
                2000,
                errors,
            ) {
                for (i, v) in a.iter().enumerate() {
                    hex(
                        Some(v),
                        &format!("reviewedKnowledge.correctionKeys.{i}"),
                        "",
                        16,
                        errors,
                    );
                }
            }
            keys(m, &["basis", "runId", "correctionKeys"], path, errors);
        }
        Some("no_run") => keys(m, &["basis"], path, errors),
        _ => errors.push(issue("reviewedKnowledge.basis", "Invalid input")),
    }
}
pub(super) fn parse(req: &Request) -> Result<Value, Problem> {
    let obj = fields::object(req)?;
    let mut errors = Vec::new();
    let mut body = Value::Object(obj.clone());
    fields::choice(
        "to",
        obj.get("to"),
        &[
            "proposed",
            "ready",
            "running",
            "blocked",
            "in_review",
            "accepted",
            "failed",
            "cancelled",
        ],
        &mut errors,
    );
    body["reason"] = json!(fields::text(
        obj.get("reason"),
        "reason",
        1,
        2000,
        &mut errors
    ));
    if obj.contains_key("reviewedRunId") {
        integration_input::uuid("reviewedRunId", obj.get("reviewedRunId"), &mut errors);
    }
    if obj.contains_key("evidenceIds") {
        uuids(obj.get("evidenceIds"), "evidenceIds", &mut errors);
    }
    for key in ["noEvidenceCited", "noPullRequestReviewed"] {
        if obj.get(key).is_some_and(|v| v != true) {
            errors.push(issue(key, "Invalid input: expected true"));
        }
    }
    if let Some(v) = obj.get("continueFrom") {
        pull(v, "continueFrom", false, &mut errors);
    }
    if let Some(v) = obj.get("reviewedPullRequest") {
        pull(v, "reviewedPullRequest", true, &mut errors);
    }
    if let Some(v) = obj.get("criterionAssessments") {
        assessments(v, &mut errors);
    }
    if let Some(v) = obj.get("reviewedKnowledge") {
        knowledge(v, &mut errors);
    }
    fields::check_keys(
        obj,
        &[
            "to",
            "reason",
            "reviewedRunId",
            "evidenceIds",
            "noEvidenceCited",
            "continueFrom",
            "reviewedPullRequest",
            "noPullRequestReviewed",
            "criterionAssessments",
            "reviewedKnowledge",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(fields::invalid(errors));
    }
    Ok(body)
}
