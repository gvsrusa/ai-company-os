use super::*;
use crate::{request::JsonBody, tenants::issue};

pub(super) fn parse(req: &Request, action: Action) -> Result<Value, Problem> {
    use Action::*;
    if matches!(action, Withdraw | Seen)
        && req
            .extensions()
            .get::<JsonBody>()
            .is_none_or(|v| v.0.is_null())
    {
        return Ok(json!({}));
    }
    let obj = input::object(req)?;
    let keys: &[&str] = match action {
        Ask => &[
            "reviewTransitionId",
            "assigneeUserId",
            "question",
            "runId",
            "evidenceId",
        ],
        Redirect => &["reviewTransitionId", "assigneeUserId"],
        Answer => &["answer"],
        Return => &["reviewTransitionId", "reason"],
        Withdraw | Seen => &[],
    };
    let mut data = json!({});
    let mut errors = vec![];
    let mut valid_types = true;
    for &key in keys {
        let value = obj.get(key);
        if matches!(key, "runId" | "evidenceId") && value.is_none() {
            continue;
        }
        let max = match key {
            "question" => 2000,
            "answer" => 4000,
            "reason" => 500,
            _ => 0,
        };
        valid_types &= value.is_some_and(Value::is_string);
        if max > 0 {
            data[key] = json!(input::text(value, key, 1, max, &mut errors));
        } else if let Some(s) = integration_input::string(key, value, &mut errors) {
            if !valid_dto_uuid(s) {
                errors.push(issue(key, "Invalid UUID"));
            }
            data[key] = json!(s);
        }
    }
    let prev = errors.len();
    input::check_keys(obj, keys, &mut errors);
    if matches!(action, Ask)
        && valid_types
        && errors.len() == prev
        && obj.contains_key("runId") == obj.contains_key("evidenceId")
    {
        errors.push(issue("runId", "cite exactly one of runId or evidenceId"));
    }
    if errors.is_empty() {
        Ok(data)
    } else {
        Err(input::invalid(errors))
    }
}
