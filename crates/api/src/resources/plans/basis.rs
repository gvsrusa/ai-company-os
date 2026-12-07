//! ADR-0217: the preview basis a Cowork plan draft is created against. The preview signs what the
//! person reviewed for the caller, tenant, objective, project and employee; the create checks the
//! signature and compares every field with what is true now, inside the transaction that creates
//! the draft and its dispatch.
use super::eligibility::Snapshot;
use super::*;
use aicos_js_json::stringify::canonical;
use axum::http::StatusCode;

/// The caller and selection a basis is signed for.
pub(super) struct Binding<'a> {
    pub tenant: &'a str,
    pub user: &'a str,
    pub objective: &'a str,
    pub project: &'a str,
    pub agent: &'a str,
}
impl Binding<'_> {
    fn key(&self) -> String {
        format!(
            "plan-basis:v1\n{}\n{}\n{}\n{}\n{}",
            self.tenant, self.user, self.objective, self.project, self.agent
        )
    }
}

/// What is true now for an eligible selection, in the shape of `PlanDraftPinnedBasis`.
pub(super) fn of(s: &Snapshot) -> Result<Value, Problem> {
    let pool: Option<&str> = s.agent.try_get("worker_pool_id")?;
    Ok(json!({
        "objectiveVersion": s.objective.try_get::<i32, _>("version")?,
        "projectVersion": s.project_version,
        "agentVersion": s.agent.try_get::<i32, _>("version")?,
        "policyVersion": s.policy_version,
        "execution": if pool.is_some() { "pool" } else { "platform" },
        "workerPoolId": pool,
        "routes": s.routes,
        "limits": s.limits,
    }))
}

/// The basis with its signature, as the preview returns it.
pub(super) fn sign(app: &App, binding: &Binding, basis: &Value) -> Value {
    let mut signed = basis.clone();
    signed["token"] = json!(app.cursors.seal(&binding.key(), &canonical(basis)));
    signed
}

/// The reviewed fields of a submitted basis, once its signature holds for this caller and
/// selection. A basis issued to someone else, for another selection, or edited, is refused.
pub(super) fn verify(app: &App, binding: &Binding, submitted: &Value) -> Result<Value, Problem> {
    let mut fields = submitted.clone();
    let token = fields
        .as_object_mut()
        .and_then(|o| o.remove("token"))
        .and_then(|t| t.as_str().map(str::to_owned))
        .ok_or(Problem::Internal)?;
    match app.cursors.open(&binding.key(), &token) {
        Some(payload) if payload == canonical(&fields) => Ok(fields),
        _ => Err(stale(
            "The preview you reviewed was not issued to you for this objective, project and employee. Nothing was drafted and nothing was spent. Check the plan again, then draft it.".into(),
        )),
    }
}

/// 412 when anything the person reviewed is no longer true.
pub(super) fn compare(reviewed: &Value, current: &Value) -> Result<(), Problem> {
    let changes = changed(reviewed, current);
    if changes.is_empty() {
        return Ok(());
    }
    Err(stale(format!(
        "What you reviewed changed before the plan was drafted: {}. Nothing was drafted and nothing was spent. Review the plan again, then draft it.",
        changes.join("; ")
    )))
}

/// What differs between a reviewed and a current basis, in words, in a fixed order.
pub(super) fn changed(reviewed: &Value, current: &Value) -> Vec<String> {
    let mut out = vec![];
    for (key, what) in [
        ("objectiveVersion", "the objective"),
        ("projectVersion", "the project"),
        ("agentVersion", "the planner"),
        ("policyVersion", "the execution policy"),
    ] {
        if canonical(&reviewed[key]) != canonical(&current[key]) {
            out.push(format!(
                "{what} changed (version {} is now {})",
                reviewed[key], current[key]
            ));
        }
    }
    if reviewed["execution"] != current["execution"]
        || reviewed["workerPoolId"] != current["workerPoolId"]
    {
        out.push("where the planning call runs changed".into());
    }
    if canonical(&reviewed["routes"]) != canonical(&current["routes"]) {
        out.push("the model routes the planner may use changed".into());
    }
    if canonical(&reviewed["limits"]) != canonical(&current["limits"]) {
        out.push("the planning limits changed".into());
    }
    out
}

fn stale(detail: String) -> Problem {
    Problem::Refused(
        StatusCode::PRECONDITION_FAILED,
        "precondition_failed",
        detail,
    )
}

/// 428: a Cowork intent arrived without the preview basis it was reviewed against.
pub(super) fn required() -> Problem {
    Problem::Refused(
        StatusCode::PRECONDITION_REQUIRED,
        "precondition_required",
        "A Cowork plan is drafted against the preview you reviewed: send its basis (from the plan draft preview). Nothing was drafted and nothing was spent.".into(),
    )
}

/// Request validation of `basis`, matching `PlanDraftPreviewBasis` (strict).
pub(super) fn input(v: &Value, errors: &mut Vec<Value>) -> Value {
    let Some(o) = v.as_object() else {
        errors.push(issue(
            "basis",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(Some(v))
            ),
        ));
        return Value::Null;
    };
    for (key, min) in [
        ("objectiveVersion", 1),
        ("projectVersion", 1),
        ("agentVersion", 1),
        ("policyVersion", 0),
    ] {
        let path = format!("basis.{key}");
        let message = format!(
            "Too small: expected number to be >{}",
            if min == 1 { "0" } else { "=0" }
        );
        input::integer_at_least(o.get(key), &path, min, &message, errors);
    }
    input::choice(
        "basis.execution",
        o.get("execution"),
        &["platform", "pool"],
        errors,
    );
    match o.get("workerPoolId") {
        Some(Value::Null) => {}
        other => {
            uuid("basis.workerPoolId", other, errors);
        }
    }
    match o.get("routes").and_then(Value::as_array) {
        Some(routes) => {
            if routes.is_empty() || routes.len() > 50 {
                errors.push(issue("basis.routes", "expected 1 to 50 routes"));
            }
            for (i, r) in routes.iter().enumerate() {
                if !r.as_str().is_some_and(|s| (1..=300).contains(&s.len())) {
                    errors.push(issue(
                        &format!("basis.routes.{i}"),
                        "expected a model route",
                    ));
                }
            }
        }
        None => errors.push(issue(
            "basis.routes",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(o.get("routes"))
            ),
        )),
    }
    match o.get("limits").and_then(Value::as_object) {
        Some(l) => {
            for key in ["maxTotalTokens", "maxCostMicros", "maxDurationSeconds"] {
                if !l.get(key).is_some_and(Value::is_number) {
                    errors.push(issue(
                        &format!("basis.limits.{key}"),
                        &format!(
                            "Invalid input: expected number, received {}",
                            type_name(l.get(key))
                        ),
                    ));
                }
            }
            let mut extra = vec![];
            input::check_keys(
                l,
                &["maxTotalTokens", "maxCostMicros", "maxDurationSeconds"],
                &mut extra,
            );
            if !extra.is_empty() {
                errors.push(issue("basis.limits", "unrecognized keys"));
            }
        }
        None => errors.push(issue(
            "basis.limits",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(o.get("limits"))
            ),
        )),
    }
    if !o
        .get("token")
        .and_then(Value::as_str)
        .is_some_and(|t| (1..=4096).contains(&t.len()))
    {
        errors.push(issue("basis.token", "expected the preview's token"));
    }
    let mut extra = vec![];
    input::check_keys(
        o,
        &[
            "objectiveVersion",
            "projectVersion",
            "agentVersion",
            "policyVersion",
            "execution",
            "workerPoolId",
            "routes",
            "limits",
            "token",
        ],
        &mut extra,
    );
    if !extra.is_empty() {
        errors.push(issue("basis", "unrecognized keys"));
    }
    v.clone()
}

/// Request validation of `intent`, matching `CoworkPlanningIntent` (strict, trimmed 1–4000).
pub(super) fn intent(v: &Value, errors: &mut Vec<Value>) -> Value {
    let Some(o) = v.as_object() else {
        errors.push(issue(
            "intent",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(Some(v))
            ),
        ));
        return Value::Null;
    };
    let prompt = input::text(o.get("prompt"), "intent.prompt", 1, 4000, errors);
    let mut extra = vec![];
    input::check_keys(o, &["prompt"], &mut extra);
    if !extra.is_empty() {
        errors.push(issue("intent", "unrecognized keys"));
    }
    json!({"prompt": prompt})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn basis() -> Value {
        json!({"objectiveVersion":2,"projectVersion":3,"agentVersion":1,"policyVersion":0,
            "execution":"platform","workerPoolId":null,"routes":["ollama:qwen3:4b"],
            "limits":{"maxTotalTokens":60000,"maxCostMicros":1000000,"maxDurationSeconds":600}})
    }

    #[test]
    fn an_unchanged_basis_compares_equal_whatever_the_key_order() {
        let mut reordered = json!({});
        for (k, v) in basis().as_object().unwrap().iter().rev() {
            reordered[k] = v.clone();
        }
        assert!(changed(&basis(), &reordered).is_empty());
        assert!(compare(&basis(), &basis()).is_ok());
    }

    #[test]
    fn a_changed_policy_or_project_is_named() {
        let mut now = basis();
        now["policyVersion"] = json!(1);
        now["projectVersion"] = json!(4);
        let changes = changed(&basis(), &now);
        assert_eq!(
            changes,
            vec![
                "the project changed (version 3 is now 4)",
                "the execution policy changed (version 0 is now 1)"
            ]
        );
        let (status, code, _) = compare(&basis(), &now).unwrap_err().description();
        assert_eq!(
            (status, code),
            (StatusCode::PRECONDITION_FAILED, "precondition_failed")
        );
    }

    #[test]
    fn routes_limits_and_location_are_compared() {
        let mut now = basis();
        now["routes"] = json!(["ollama:qwen3:8b"]);
        now["limits"]["maxCostMicros"] = json!(5);
        now["execution"] = json!("pool");
        assert_eq!(changed(&basis(), &now).len(), 3);
    }

    #[test]
    fn a_missing_basis_is_428() {
        let (status, code, _) = required().description();
        assert_eq!(
            (status, code),
            (StatusCode::PRECONDITION_REQUIRED, "precondition_required")
        );
    }

    #[test]
    fn intent_is_trimmed_and_bounded_like_zod() {
        let mut errors = vec![];
        assert_eq!(
            intent(&json!({"prompt":"  Ship it \n"}), &mut errors),
            json!({"prompt":"Ship it"})
        );
        assert!(errors.is_empty());
        intent(&json!({"prompt":"   "}), &mut errors);
        assert_eq!(errors.len(), 1);
        let mut errors = vec![];
        intent(&json!({"prompt":"x".repeat(4001)}), &mut errors);
        assert_eq!(errors.len(), 1);
        let mut errors = vec![];
        intent(&json!({"prompt":"é".repeat(4000)}), &mut errors);
        assert!(errors.is_empty());
        intent(&json!({"prompt":"ok","extra":1}), &mut errors);
        assert_eq!(errors.len(), 1);
    }

    #[test]
    fn basis_input_is_strict() {
        let mut ok = basis();
        ok["token"] = json!("t.s");
        let mut errors = vec![];
        input(&ok, &mut errors);
        assert!(errors.is_empty(), "{errors:?}");
        let mut bad = ok.clone();
        bad["policyVersion"] = json!(-1);
        bad["routes"] = json!([]);
        bad["surplus"] = json!(true);
        input(&bad, &mut errors);
        assert_eq!(errors.len(), 3, "{errors:?}");
        let mut errors = vec![];
        let mut no_token = basis();
        no_token["workerPoolId"] = json!("not-a-uuid");
        input(&no_token, &mut errors);
        assert_eq!(errors.len(), 2, "{errors:?}");
    }
}
