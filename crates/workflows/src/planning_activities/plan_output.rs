//! Validate the planner's untrusted, tool-free answer before creating draft tasks.
use crate::hosted::spend::clipped;
use serde_json::{Value, json};
use std::collections::HashSet;

fn kind(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::String(_)) => "string",
        Some(Value::Number(_)) => "number",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}
fn issue(errors: &mut Vec<String>, path: &str, message: String) {
    if errors.len() < 3 {
        errors.push(format!("{path}: {message}"))
    }
}
fn expected(errors: &mut Vec<String>, path: &str, ty: &str, value: Option<&Value>) {
    issue(
        errors,
        path,
        format!("Invalid input: expected {ty}, received {}", kind(value)),
    )
}
fn unknown(v: &Value, allowed: &[&str], path: &str, errors: &mut Vec<String>) {
    let keys = v
        .as_object()
        .into_iter()
        .flat_map(|m| m.keys())
        .filter(|k| !allowed.contains(&k.as_str()))
        .map(|k| format!("\"{k}\""))
        .collect::<Vec<_>>();
    if !keys.is_empty() {
        issue(
            errors,
            path,
            format!(
                "Unrecognized key{}: {}",
                if keys.len() == 1 { "" } else { "s" },
                keys.join(", ")
            ),
        )
    }
}
fn count(errors: &mut Vec<String>, path: &str, ty: &str, len: usize, min: usize, max: usize) {
    let unit = if ty == "array" { "items" } else { "characters" };
    if len < min {
        issue(
            errors,
            path,
            format!("Too small: expected {ty} to have >={min} {unit}"),
        )
    }
    if len > max {
        issue(
            errors,
            path,
            format!("Too big: expected {ty} to have <={max} {unit}"),
        )
    }
}
fn task_key(v: &str) -> bool {
    (1..=40).contains(&v.len())
        && v.as_bytes()[0].is_ascii_alphanumeric()
        && v.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}
fn string(path: &str, value: Option<&Value>, field: &str, errors: &mut Vec<String>) -> String {
    let Some(s) = value.and_then(Value::as_str) else {
        expected(errors, path, "string", value);
        return String::new();
    };
    if matches!(field, "key" | "dependsOn") {
        if !task_key(s) {
            issue(
                errors,
                path,
                "lowercase letters, digits and dashes (max 40)".into(),
            )
        }
        return s.into();
    }
    if field == "requirements" {
        if !s.strip_prefix("REQ-").is_some_and(|n| {
            !n.is_empty() && !n.starts_with('0') && n.bytes().all(|b| b.is_ascii_digit())
        }) {
            issue(errors, path, "a requirement key such as REQ-3".into())
        }
        return s.into();
    }
    let s = s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    let (min, max) = match field {
        "title" => (1, 300),
        "description" => (0, 10000),
        _ => (1, 500),
    };
    count(errors, path, "string", s.encode_utf16().count(), min, max);
    s.into()
}
fn cycle<'a>(
    tasks: &'a [Value],
    key: &'a str,
    active: &mut Vec<&'a str>,
    done: &mut HashSet<&'a str>,
) -> Option<Vec<&'a str>> {
    if let Some(i) = active.iter().position(|k| *k == key) {
        let mut path = active[i..].to_vec();
        path.push(key);
        return Some(path);
    }
    if !done.insert(key) {
        return None;
    }
    active.push(key);
    let task = tasks.iter().find(|t| t["key"] == key)?;
    for dep in task["dependsOn"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if let Some(c) = cycle(tasks, dep, active, done) {
            return Some(c);
        }
    }
    active.pop();
    None
}
pub(super) fn parse(text: &str, reqs: &Value) -> Result<Vec<Value>, String> {
    let text = text.trim();
    let fenced = text
        .strip_prefix("```")
        .and_then(|r| r.strip_suffix("```"))
        .and_then(|r| {
            let (lang, body) = r.split_once('\n')?;
            matches!(lang.trim_end(), "" | "json").then_some(body.trim())
        });
    let raw: Value = serde_json::from_str(fenced.unwrap_or(text))
        .map_err(|_| "The planner did not answer with a JSON object.")?;
    let mut issues = vec![];
    let mut tasks = vec![];
    if !raw.is_object() {
        expected(&mut issues, "(root)", "object", Some(&raw))
    } else {
        if let Some(list) = raw["tasks"].as_array() {
            for (i, t) in list.iter().enumerate() {
                let p = format!("tasks.{i}");
                if !t.is_object() {
                    expected(&mut issues, &p, "object", Some(t));
                    continue;
                }
                let mut task = json!({});
                for field in ["key", "title", "description"] {
                    if field == "description" && t.get(field).is_none() {
                        task[field] = json!("");
                        continue;
                    }
                    task[field] = json!(string(
                        &format!("{p}.{field}"),
                        t.get(field),
                        field,
                        &mut issues
                    ));
                }
                for (field, limit) in [
                    ("acceptanceCriteria", 20),
                    ("dependsOn", 30),
                    ("requirements", 50),
                ] {
                    let path = format!("{p}.{field}");
                    let mut values = vec![];
                    if let Some(value) = t.get(field) {
                        if let Some(items) = value.as_array() {
                            for (j, q) in items.iter().enumerate() {
                                values.push(string(
                                    &format!("{path}.{j}"),
                                    Some(q),
                                    field,
                                    &mut issues,
                                ));
                            }
                            count(&mut issues, &path, "array", items.len(), 0, limit);
                        } else {
                            expected(&mut issues, &path, "array", Some(value))
                        }
                    }
                    task[field] = json!(values);
                }
                unknown(
                    t,
                    &[
                        "key",
                        "title",
                        "description",
                        "acceptanceCriteria",
                        "dependsOn",
                        "requirements",
                    ],
                    &p,
                    &mut issues,
                );
                tasks.push(task);
            }
            count(&mut issues, "tasks", "array", list.len(), 1, 30);
        } else {
            expected(&mut issues, "tasks", "array", raw.get("tasks"))
        }
        unknown(&raw, &["tasks"], "(root)", &mut issues);
    }
    if !issues.is_empty() {
        return Err(clipped(
            &format!(
                "The planner's answer does not match the plan format ({}).",
                issues.join("; ")
            ),
            1000,
        ));
    }
    let mut keys = HashSet::new();
    for t in &tasks {
        let k = t["key"].as_str().unwrap();
        if !keys.insert(k) {
            return Err(format!("The planner used the task key {k} twice."));
        }
    }
    for t in &tasks {
        for dep in t["dependsOn"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
        {
            if !keys.contains(dep) {
                return Err(format!(
                    "Task {} depends on {dep}, which is not in the plan.",
                    t["key"].as_str().unwrap()
                ));
            }
        }
    }
    for t in &mut tasks {
        let key = t["key"].as_str().unwrap().to_owned();
        let terms = t["requirements"].as_array_mut().unwrap();
        for term in terms.iter().filter_map(Value::as_str) {
            if !reqs
                .as_array()
                .into_iter()
                .flatten()
                .any(|r| r["key"] == term)
            {
                return Err(format!(
                    "Task {key} names requirement {term}, which was not given for this plan."
                ));
            }
        }
        let mut seen = HashSet::new();
        terms.retain(|k| seen.insert(k.clone()));
    }
    let self_cycle = tasks.iter().find_map(|t| {
        let k = t["key"].as_str()?;
        t["dependsOn"]
            .as_array()?
            .contains(&t["key"])
            .then_some(vec![k, k])
    });
    let mut done = HashSet::new();
    if let Some(path) = self_cycle.or_else(|| {
        tasks
            .iter()
            .find_map(|t| cycle(&tasks, t["key"].as_str().unwrap(), &mut vec![], &mut done))
    }) {
        return Err(format!(
            "The planned dependencies form a cycle ({}).",
            path.join(" → ")
        ));
    }
    Ok(tasks)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn normalizes_fenced_tasks_and_validates_dependency_and_requirement_keys() {
        let reqs = json!([{"key":"REQ-3"}]);
        let input = "```json\n{\"tasks\":[{\"key\":\"a\",\"title\":\"  Implement  \",\"requirements\":[\"REQ-3\",\"REQ-3\"]},{\"key\":\"b\",\"title\":\"Test\",\"dependsOn\":[\"a\"]}]}\n```";
        let tasks = parse(input, &reqs).unwrap();
        assert_eq!(
            tasks[0],
            json!({"key":"a","title":"Implement","description":"","acceptanceCriteria":[],"dependsOn":[],"requirements":["REQ-3"]})
        );
        assert_eq!(tasks[1]["dependsOn"], json!(["a"]));
        assert_eq!(
            parse(input, &json!([])).unwrap_err(),
            "Task a names requirement REQ-3, which was not given for this plan."
        );
        for (deps, msg) in [
            (
                vec!["missing"],
                "Task a depends on missing, which is not in the plan.",
            ),
            (vec!["a"], "The planned dependencies form a cycle (a → a)."),
            (
                vec!["b"],
                "The planned dependencies form a cycle (a → b → a).",
            ),
        ] {
            let mut modified = tasks.clone();
            modified[0]["dependsOn"] = json!(deps);
            assert_eq!(
                parse(&json!({"tasks":modified}).to_string(), &reqs).unwrap_err(),
                msg
            );
        }
    }
    #[test]
    fn retains_order_and_limits_for_untrusted_answers() {
        assert_eq!(
            parse("no plan", &json!([])).unwrap_err(),
            "The planner did not answer with a JSON object."
        );
        assert_eq!(
            parse(
                r#"{"tasks":[{"key":"!!!","title":"","description":5,"extra":true}]}"#,
                &json!([])
            )
            .unwrap_err(),
            "The planner's answer does not match the plan format (tasks.0.key: lowercase letters, digits and dashes (max 40); tasks.0.title: Too small: expected string to have >=1 characters; tasks.0.description: Invalid input: expected string, received number)."
        );
    }
}
