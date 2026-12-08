//! ADR-0222 §5–6: resolve one person's remembered picker defaults for one employee and
//! destination against the facts that are true now. Pure: the caller reads the facts in the same
//! transaction that uses the result. Mirrors `resolvePickerDefaults` in `@aicos/contracts`.
use serde_json::{Value, json};

/// What is true now, as read by the caller.
pub(crate) struct Facts<'a> {
    pub name: &'a str,
    /// `active`, `paused` or `retired`.
    pub status: &'a str,
    /// The employee's routes, in its order.
    pub routes: &'a [String],
    /// Routes the company's current execution policy allows.
    pub allowed: &'a [String],
    pub policy_version: i64,
    /// Permission modes the destination's route declares; `None` while unknown (before 08).
    pub permission_modes: Option<&'a [String]>,
    /// Reasoning levels the destination's route declares; `None` while unknown (before 08).
    pub reasoning_levels: Option<&'a [String]>,
}

fn ready(value: &str, source: &str) -> Value {
    json!({"state":"ready","value":value,"source":source})
}
fn review(reason: &str, detail: String) -> Value {
    json!({"state":"needsReview","reason":reason,"detail":detail})
}

/// `defaults` is the stored (or safe default) `PickerDefaults`: `model`, `permission`,
/// `reasoning` choices and `lastUsed`. Returns `{eligible, reason, model, permission, reasoning}`.
pub(crate) fn resolve(f: &Facts, defaults: &Value) -> Value {
    let eligible: Vec<&String> = f.routes.iter().filter(|r| f.allowed.contains(r)).collect();
    let policy = if f.policy_version == 0 {
        "the default execution policy".to_owned()
    } else {
        format!("execution policy version {}", f.policy_version)
    };
    let check_route = |route: &str, source: &str, what: &str| -> Value {
        if !f.routes.iter().any(|r| r == route) {
            review(
                "routeRemoved",
                format!(
                    "The {what} model {route} is no longer one of {}'s routes. Choose a model again.",
                    f.name
                ),
            )
        } else if !f.allowed.iter().any(|r| r == route) {
            review(
                "routeNotAllowed",
                format!(
                    "The {what} model {route} is not allowed by {policy}. Choose an allowed model."
                ),
            )
        } else {
            ready(route, source)
        }
    };
    let first = || match eligible.first() {
        Some(r) => ready(r, "employee"),
        None => review(
            "noAllowedRoute",
            format!(
                "None of {}'s model routes is allowed by {policy}, so it cannot be used here.",
                f.name
            ),
        ),
    };
    let model = match (
        defaults["model"]["mode"].as_str(),
        defaults["model"]["value"].as_str(),
    ) {
        (Some("fixed"), Some(v)) => check_route(v, "fixed", "chosen"),
        _ => match defaults["lastUsed"]["model"].as_str() {
            Some(v) => check_route(v, "lastUsed", "last used"),
            None => first(),
        },
    };
    let capability = |key: &str, known: Option<&[String]>, label: &str, fallback: Option<&str>| {
        let Some(known) = known else {
            return json!({"state":"unavailable","reason":"capabilityUnknown",
                "detail":format!("This route declares no {label} control yet, so none is sent.")});
        };
        let (value, source) = match (
            defaults[key]["mode"].as_str(),
            defaults[key]["value"].as_str(),
        ) {
            (Some("fixed"), Some(v)) => (Some(v), "fixed"),
            _ => match defaults["lastUsed"][key].as_str() {
                Some(v) => (Some(v), "lastUsed"),
                None => (fallback.or(known.first().map(String::as_str)), "default"),
            },
        };
        match value {
            Some(v) if known.iter().any(|k| k == v) => ready(v, source),
            Some(v) => review(
                "valueUnavailable",
                format!(
                    "The remembered {label} \"{v}\" is not offered by this route. Choose again."
                ),
            ),
            None => json!({"state":"unavailable","reason":"capabilityUnknown",
                "detail":format!("This route offers no {label} choice.")}),
        }
    };
    let permission = capability("permission", f.permission_modes, "permission", Some("ask"));
    let reasoning = capability("reasoning", f.reasoning_levels, "reasoning", None);
    let reason = match f.status {
        "active" => Value::Null,
        "paused" => json!(format!(
            "{} is paused, so it is not offered for new work. Enable it, or pick another employee.",
            f.name
        )),
        _ => json!(format!("{} is retired and cannot take new work.", f.name)),
    };
    json!({
        "eligible": f.status == "active",
        "reason": reason,
        "model": model,
        "permission": permission,
        "reasoning": reasoning,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| (*x).to_owned()).collect()
    }
    fn defaults(model: Value, last: Option<&str>) -> Value {
        json!({"model":model,"permission":{"mode":"fixed","value":"ask"},
               "reasoning":{"mode":"lastUsed"},"lastUsed":{"model":last}})
    }

    #[test]
    fn a_remembered_route_is_revalidated() {
        let routes = s(&["ollama:qwen3:4b", "openai:gpt-4.1"]);
        let allowed = s(&["ollama:qwen3:4b"]);
        let facts = Facts {
            name: "Ada",
            status: "active",
            routes: &routes,
            allowed: &allowed,
            policy_version: 4,
            permission_modes: None,
            reasoning_levels: None,
        };
        let r = resolve(&facts, &defaults(json!({"mode":"lastUsed"}), None));
        assert_eq!(r["eligible"], json!(true));
        assert_eq!(r["model"], ready("ollama:qwen3:4b", "employee"));
        let r = resolve(
            &facts,
            &defaults(json!({"mode":"lastUsed"}), Some("ollama:qwen3:4b")),
        );
        assert_eq!(r["model"]["source"], json!("lastUsed"));
        let r = resolve(
            &facts,
            &defaults(json!({"mode":"fixed","value":"openai:gpt-4.1"}), None),
        );
        assert_eq!(r["model"]["reason"], json!("routeNotAllowed"));
        let r = resolve(
            &facts,
            &defaults(json!({"mode":"lastUsed"}), Some("x:removed")),
        );
        assert_eq!(r["model"]["reason"], json!("routeRemoved"));
        // Unknown capabilities are never sent.
        assert_eq!(r["permission"]["state"], json!("unavailable"));
        assert_eq!(r["reasoning"]["reason"], json!("capabilityUnknown"));
    }

    #[test]
    fn no_allowed_route_and_paused_employees_need_review() {
        let routes = s(&["openai:gpt-4.1"]);
        let (modes, levels) = (s(&["ask"]), s(&["low", "high"]));
        let facts = Facts {
            name: "Rex",
            status: "paused",
            routes: &routes,
            allowed: &[],
            policy_version: 0,
            permission_modes: Some(&modes),
            reasoning_levels: Some(&levels),
        };
        let mut d = defaults(json!({"mode":"lastUsed"}), None);
        d["permission"] = json!({"mode":"fixed","value":"autoReadOnly"});
        let r = resolve(&facts, &d);
        assert_eq!(r["eligible"], json!(false));
        assert!(r["reason"].as_str().unwrap().contains("paused"));
        assert_eq!(r["model"]["reason"], json!("noAllowedRoute"));
        assert_eq!(r["permission"]["reason"], json!("valueUnavailable"));
        assert_eq!(r["reasoning"], ready("low", "default"));
    }
}
