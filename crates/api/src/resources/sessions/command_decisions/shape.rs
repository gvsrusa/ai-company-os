//! Strict shapes of the 14e bodies (mirrors `packages/contracts/src/session-command-decisions.ts`)
//! and the digests that bind requests and responses.
use crate::resources::{input, sha256};
use crate::tenants::{issue, type_name};
use serde_json::{Map, Value, json};

pub(super) const PROMPT_MAX: usize = 2000;
pub(super) const OPTIONS_MAX: usize = 20;
pub(super) const LABEL_MAX: usize = 200;
pub(super) const TEXT_MAX: i32 = 4000;
pub(super) const TEXT_DEFAULT: i32 = 2000;
pub(super) const EXPIRY_MIN: i32 = 30;
pub(super) const EXPIRY_MAX: i32 = 86_400;
pub(super) const ARGUMENTS_MAX: usize = 8000;
pub(super) const DETAIL_MAX: usize = 500;

fn uuid(obj: &Map<String, Value>, key: &str, errors: &mut Vec<Value>) -> String {
    match obj
        .get(key)
        .and_then(Value::as_str)
        .and_then(crate::http::parsed_uuid)
    {
        Some(u) => u.to_string(),
        None => {
            errors.push(issue(key, "Invalid UUID"));
            String::new()
        }
    }
}

pub(super) fn digest_field(obj: &Map<String, Value>, key: &str, errors: &mut Vec<Value>) -> String {
    match obj.get(key).and_then(Value::as_str) {
        Some(s) if input::content_digest(s) => s.to_owned(),
        _ => {
            errors.push(issue(key, "Expected a sha256: digest"));
            String::new()
        }
    }
}

fn text(obj: &Map<String, Value>, key: &str, max: usize, errors: &mut Vec<Value>) -> String {
    input::text(obj.get(key), key, 1, max, errors)
        .unwrap_or_default()
        .to_owned()
}

fn int(obj: &Map<String, Value>, key: &str, min: i32, max: i32, errors: &mut Vec<Value>) -> i32 {
    if obj.get(key).is_none() {
        errors.push(issue(
            key,
            "Invalid input: expected number, received undefined",
        ));
        return 0;
    }
    input::bounded_integer(obj, key, 0, min, max, errors)
}

fn option_id(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=64).contains(&b.len())
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_' || *c == b'-')
}

/// A request the run asks: its kind, client key, expiry and the canonical body its digest binds.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct RequestSpec {
    pub kind: &'static str,
    pub client: String,
    pub expires_in: i32,
    /// Canonical, field-ordered body (everything but the client key).
    pub body: Value,
}

impl RequestSpec {
    pub fn digest(&self) -> String {
        sha256(&format!("aicos turn decision request v1\n{}", self.body))
    }
}

/// `POST /v1/agent-runs/{runId}/session-decisions`: a question or an invocation decision.
pub(super) fn request(obj: &Map<String, Value>) -> Result<RequestSpec, Vec<Value>> {
    let mut errors = vec![];
    let client = uuid(obj, "clientRequestId", &mut errors);
    let expires_in = int(obj, "expiresInSeconds", EXPIRY_MIN, EXPIRY_MAX, &mut errors);
    let body = match obj.get("kind").and_then(Value::as_str) {
        Some("question") => question(obj, &mut errors),
        Some("invocation") => invocation(obj, &mut errors),
        other => {
            errors.push(issue(
                "kind",
                &format!(
                    "Invalid option: expected one of \"question\"|\"invocation\", received {}",
                    other
                        .map(|s| format!("\"{s}\""))
                        .unwrap_or_else(|| type_name(obj.get("kind")).into())
                ),
            ));
            Value::Null
        }
    };
    let kind = if obj.get("kind").and_then(Value::as_str) == Some("question") {
        "question"
    } else {
        "invocation"
    };
    if errors.is_empty() {
        Ok(RequestSpec {
            kind,
            client,
            expires_in,
            body,
        })
    } else {
        Err(errors)
    }
}

fn question(obj: &Map<String, Value>, errors: &mut Vec<Value>) -> Value {
    input::check_keys(
        obj,
        &[
            "clientRequestId",
            "kind",
            "expiresInSeconds",
            "prompt",
            "mode",
            "options",
            "minSelections",
            "maxSelections",
            "maxLength",
        ],
        errors,
    );
    let prompt = text(obj, "prompt", PROMPT_MAX, errors);
    let mode = obj.get("mode").and_then(Value::as_str).unwrap_or("");
    if !["single", "multiple", "text"].contains(&mode) {
        errors.push(issue(
            "mode",
            "Invalid option: expected one of \"single\"|\"multiple\"|\"text\"",
        ));
    }
    let mut options = vec![];
    match obj.get("options") {
        None => {}
        Some(Value::Array(a)) if a.len() <= OPTIONS_MAX => {
            for (i, o) in a.iter().enumerate() {
                let Some(o) = o.as_object() else {
                    errors.push(issue(&format!("options.{i}"), "Expected an object"));
                    continue;
                };
                input::check_keys(o, &["id", "label"], errors);
                let id = o.get("id").and_then(Value::as_str).unwrap_or("");
                if !option_id(id) {
                    errors.push(issue(
                        &format!("options.{i}.id"),
                        "Expected 1-64 lowercase letters, digits, '_' or '-'",
                    ));
                }
                let label = input::text(
                    o.get("label"),
                    &format!("options.{i}.label"),
                    1,
                    LABEL_MAX,
                    errors,
                )
                .unwrap_or_default();
                options.push(json!({"id": id, "label": label}));
            }
            let mut ids: Vec<&str> = options.iter().filter_map(|o| o["id"].as_str()).collect();
            ids.sort();
            if ids.windows(2).any(|w| w[0] == w[1]) {
                errors.push(issue("options", "Option ids must be distinct"));
            }
        }
        Some(_) => errors.push(issue(
            "options",
            &format!("Expected an array of at most {OPTIONS_MAX} options"),
        )),
    }
    let n = options.len() as i32;
    let (mut min, mut max, mut len) = (None, None, None);
    match mode {
        "single" | "multiple" => {
            if n < 2 {
                errors.push(issue("options", "A choice needs at least 2 options"));
            }
            if obj.contains_key("maxLength") {
                errors.push(issue(
                    "maxLength",
                    "Only a text question has a maximum length",
                ));
            }
            if mode == "single" {
                for k in ["minSelections", "maxSelections"] {
                    if obj.contains_key(k) {
                        errors.push(issue(k, "A single choice selects exactly one option"));
                    }
                }
                (min, max) = (Some(1), Some(1));
            } else {
                let lo =
                    input::bounded_integer(obj, "minSelections", 1, 0, OPTIONS_MAX as i32, errors);
                let hi = input::bounded_integer(
                    obj,
                    "maxSelections",
                    n.max(1),
                    1,
                    OPTIONS_MAX as i32,
                    errors,
                );
                if lo > hi || hi > n.max(1) {
                    errors.push(issue(
                        "maxSelections",
                        "Expected minSelections <= maxSelections <= the number of options",
                    ));
                }
                (min, max) = (Some(lo), Some(hi));
            }
        }
        "text" => {
            if n > 0 {
                errors.push(issue("options", "A text question has no options"));
            }
            for k in ["minSelections", "maxSelections"] {
                if obj.contains_key(k) {
                    errors.push(issue(k, "A text question selects no options"));
                }
            }
            len = Some(input::bounded_integer(
                obj,
                "maxLength",
                TEXT_DEFAULT,
                1,
                TEXT_MAX,
                errors,
            ));
        }
        _ => {}
    }
    json!({"kind":"question","prompt":prompt,"mode":mode,"options":options,
        "minSelections":min,"maxSelections":max,"maxLength":len})
}

fn invocation(obj: &Map<String, Value>, errors: &mut Vec<Value>) -> Value {
    input::check_keys(
        obj,
        &[
            "clientRequestId",
            "kind",
            "expiresInSeconds",
            "toolSeq",
            "tool",
            "argumentsRedacted",
            "argumentsDigest",
            "toolRevision",
            "destination",
            "scope",
            "consequences",
        ],
        errors,
    );
    let seq = int(obj, "toolSeq", 0, i32::MAX, errors);
    let tool = text(obj, "tool", 128, errors);
    let args = match obj.get("argumentsRedacted") {
        Some(v @ Value::Object(_)) if v.to_string().chars().count() <= ARGUMENTS_MAX => v.clone(),
        _ => {
            errors.push(issue(
                "argumentsRedacted",
                &format!("Expected an object of at most {ARGUMENTS_MAX} characters as JSON"),
            ));
            Value::Null
        }
    };
    let digest = digest_field(obj, "argumentsDigest", errors);
    let revision = digest_field(obj, "toolRevision", errors);
    let destination = text(obj, "destination", 300, errors);
    let scope = text(obj, "scope", 300, errors);
    let (allow, deny) = match obj.get("consequences").and_then(Value::as_object) {
        Some(c) => {
            input::check_keys(c, &["allow", "deny"], errors);
            (
                input::text(c.get("allow"), "consequences.allow", 1, DETAIL_MAX, errors)
                    .unwrap_or_default()
                    .to_owned(),
                input::text(c.get("deny"), "consequences.deny", 1, DETAIL_MAX, errors)
                    .unwrap_or_default()
                    .to_owned(),
            )
        }
        None => {
            errors.push(issue("consequences", "Expected {allow, deny}"));
            (String::new(), String::new())
        }
    };
    json!({"kind":"invocation","toolSeq":seq,"tool":tool,"argumentsRedacted":args,
        "argumentsDigest":digest,"toolRevision":revision,"destination":destination,"scope":scope,
        "consequences":{"allow":allow,"deny":deny}})
}

/// What a question accepts, from its stored request.
#[derive(Debug, Clone)]
pub(super) struct Question {
    pub mode: String,
    pub options: Vec<String>,
    pub min: i32,
    pub max: i32,
    pub max_length: i32,
}

/// The answer to `q`: `{optionIds}` for a choice, `{text}` for a text question.
pub(super) fn answer(obj: &Map<String, Value>, q: &Question, errors: &mut Vec<Value>) -> Value {
    if q.mode == "text" {
        if obj.contains_key("optionIds") {
            errors.push(issue("optionIds", "A text question takes text"));
        }
        let t = input::text(obj.get("text"), "text", 1, q.max_length as usize, errors)
            .unwrap_or_default();
        return json!({"text": t});
    }
    if obj.contains_key("text") {
        errors.push(issue("text", "A choice question takes optionIds"));
    }
    let ids: Vec<String> = match obj.get("optionIds").and_then(Value::as_array) {
        Some(a) => a
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
        None => {
            errors.push(issue("optionIds", "Expected an array of option ids"));
            return Value::Null;
        }
    };
    let mut sorted = ids.clone();
    sorted.sort();
    sorted.dedup();
    if sorted.len() != ids.len() || ids.iter().any(|i| !q.options.contains(i)) {
        errors.push(issue(
            "optionIds",
            "Choose distinct options of this question",
        ));
    }
    let n = ids.len() as i32;
    if n < q.min || n > q.max {
        errors.push(issue(
            "optionIds",
            &format!("Choose between {} and {} options", q.min, q.max),
        ));
    }
    json!({"optionIds": ids})
}

/// `sha256:` of a person's decision body, for same-key replay.
pub(super) fn body_digest(request: &str, disposition: &str, answer: &Value) -> String {
    sha256(&format!(
        "aicos turn decision response v1\n{request}\n{disposition}\n{answer}"
    ))
}

/// The authority an invocation decision is bound to: the turn's effective-tool revision and the
/// grant state of the tool (run, employee, company policy) and the employee's status.
pub(super) fn authority(
    tool: &str,
    tool_revision: &str,
    run_tools: &[String],
    agent_tools: &[String],
    policy_tools: &[String],
    agent_status: &str,
) -> (bool, String) {
    let has = |v: &[String]| v.iter().any(|t| t == tool);
    let granted =
        has(run_tools) && has(agent_tools) && has(policy_tools) && agent_status == "active";
    (
        granted,
        sha256(&format!(
            "aicos invocation authority v1\n{tool}\n{tool_revision}\n{}\n{}\n{}\n{agent_status}",
            has(run_tools),
            has(agent_tools),
            has(policy_tools)
        )),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obj(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }
    const ID: &str = "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b";
    const D: &str = "sha256:0000000000000000000000000000000000000000000000000000000000000000";

    #[test]
    fn questions_are_strict_and_bounded() {
        let ok = request(&obj(json!({"clientRequestId":ID,"kind":"question","expiresInSeconds":60,
            "prompt":"Which?","mode":"single","options":[{"id":"a","label":"A"},{"id":"b","label":"B"}]})))
        .unwrap();
        assert_eq!(ok.kind, "question");
        assert_eq!(ok.body["maxSelections"], 1);
        assert_eq!(ok.digest(), ok.clone().digest());
        for bad in [
            json!({"clientRequestId":ID,"kind":"question","expiresInSeconds":60,"prompt":"x","mode":"single","options":[{"id":"a","label":"A"}]}),
            json!({"clientRequestId":ID,"kind":"question","expiresInSeconds":10,"prompt":"x","mode":"text"}),
            json!({"clientRequestId":ID,"kind":"question","expiresInSeconds":60,"prompt":"x","mode":"text","options":[{"id":"a","label":"A"}]}),
            json!({"clientRequestId":ID,"kind":"question","expiresInSeconds":60,"prompt":"x","mode":"single","options":[{"id":"a","label":"A"},{"id":"a","label":"B"}]}),
            json!({"clientRequestId":ID,"kind":"question","expiresInSeconds":60,"prompt":"x","mode":"multiple","maxSelections":3,"options":[{"id":"a","label":"A"},{"id":"b","label":"B"}]}),
            json!({"clientRequestId":ID,"kind":"question","expiresInSeconds":60,"prompt":"x","mode":"text","extra":1}),
            json!({"clientRequestId":"nope","kind":"question","expiresInSeconds":60,"prompt":"x","mode":"text"}),
            json!({"clientRequestId":ID,"kind":"other","expiresInSeconds":60}),
        ] {
            assert!(request(&obj(bad.clone())).is_err(), "{bad}");
        }
    }

    #[test]
    fn invocations_need_every_binding() {
        let full = json!({"clientRequestId":ID,"kind":"invocation","expiresInSeconds":300,"toolSeq":4,
            "tool":"task_details","argumentsRedacted":{"id":"[redacted]"},"argumentsDigest":D,
            "toolRevision":D,"destination":"tasks","scope":"project","consequences":{"allow":"reads","deny":"skips"}});
        let ok = request(&obj(full.clone())).unwrap();
        assert_eq!(ok.kind, "invocation");
        let mut changed = full.clone();
        changed["argumentsDigest"] = json!(D.replace("00", "11"));
        assert_ne!(request(&obj(changed)).unwrap().digest(), ok.digest());
        for k in [
            "argumentsDigest",
            "toolRevision",
            "consequences",
            "toolSeq",
            "destination",
        ] {
            let mut v = full.clone();
            v.as_object_mut().unwrap().remove(k);
            assert!(request(&obj(v)).is_err(), "{k}");
        }
    }

    #[test]
    fn answers_match_their_question() {
        let q = Question {
            mode: "multiple".into(),
            options: vec!["a".into(), "b".into(), "c".into()],
            min: 1,
            max: 2,
            max_length: 0,
        };
        let mut e = vec![];
        answer(&obj(json!({"optionIds":["a","b"]})), &q, &mut e);
        assert!(e.is_empty());
        for bad in [
            json!({"optionIds":[]}),
            json!({"optionIds":["a","a"]}),
            json!({"optionIds":["a","b","c"]}),
            json!({"optionIds":["z"]}),
            json!({"text":"hi"}),
        ] {
            let mut e = vec![];
            answer(&obj(bad.clone()), &q, &mut e);
            assert!(!e.is_empty(), "{bad}");
        }
        let t = Question {
            mode: "text".into(),
            options: vec![],
            min: 0,
            max: 0,
            max_length: 3,
        };
        let mut e = vec![];
        answer(&obj(json!({"text":"abcd"})), &t, &mut e);
        assert!(!e.is_empty());
    }

    #[test]
    fn authority_changes_with_any_grant() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let (g, a) = authority("t", D, &s(&["t"]), &s(&["t"]), &s(&["t"]), "active");
        assert!(g);
        let (g2, b) = authority("t", D, &s(&["t"]), &s(&[]), &s(&["t"]), "active");
        assert!(!g2);
        assert_ne!(a, b);
        let (g3, c) = authority("t", D, &s(&["t"]), &s(&["t"]), &s(&["t"]), "paused");
        assert!(!g3);
        assert_ne!(a, c);
    }
}
