use super::*;
use crate::tenants::{issue, type_name};
use serde_json::Map;

pub(super) struct Window {
    pub since: String,
    pub until: Option<String>,
    pub projects: Option<Vec<String>>,
}
impl Window {
    pub fn parse(obj: &Map<String, Value>, review: bool, errors: &mut Vec<Value>) -> Self {
        let mut time = |key: &str, required: bool| {
            let field = obj.get(key);
            let Some(value) = field.and_then(Value::as_str) else {
                if required || field.is_some() {
                    errors.push(issue(
                        key,
                        &format!(
                            "Invalid input: expected string, received {}",
                            type_name(field)
                        ),
                    ));
                }
                return None;
            };
            if timestamp(value).is_none() {
                errors.push(issue(key, "Invalid ISO datetime"));
            }
            Some(value.to_string())
        };
        let since = time("since", true).unwrap_or_default();
        let until = time("until", false);
        let projects = obj.get("project").map(|v| {
            let mut projects = Vec::new();
            if let Some(list) = v.as_array() {
                if list.is_empty() {
                    errors.push(issue(
                        "project",
                        "Too small: expected array to have >=1 items",
                    ));
                }
                if list.len() > 50 {
                    errors.push(issue(
                        "project",
                        "Too big: expected array to have <=50 items",
                    ));
                }
                for (n, id) in list.iter().enumerate() {
                    if let Some(id) = id.as_str() {
                        if valid_dto_uuid(id) {
                            projects.push(id.to_ascii_lowercase())
                        } else {
                            errors.push(issue(&format!("project.{n}"), "Invalid UUID"));
                        }
                    } else {
                        errors.push(issue(
                            &format!("project.{n}"),
                            &format!(
                                "Invalid input: expected string, received {}",
                                type_name(Some(id))
                            ),
                        ));
                    }
                }
            } else if !review && let Some(id) = v.as_str() {
                if valid_dto_uuid(id) {
                    projects.push(id.to_ascii_lowercase())
                } else {
                    errors.push(issue("project", "Invalid UUID"));
                }
            } else {
                errors.push(issue(
                    "project",
                    &format!(
                        "Invalid input: expected array, received {}",
                        type_name(Some(v))
                    ),
                ));
            }
            projects.sort();
            projects.dedup();
            projects
        });
        Self {
            since,
            until,
            projects,
        }
    }
    fn filter(&self) -> String {
        self.projects
            .as_ref()
            .map_or_else(|| "*".into(), |p| p.join(","))
    }
    fn end_key(&self) -> String {
        self.until
            .as_ref()
            .map(|u| format!(":until={u}"))
            .unwrap_or_default()
    }
    pub fn list_scope(&self, ctx: &TenantScope, company: &str, view: &str) -> String {
        let view = if view == "all" { "" } else { ":unreviewed" };
        format!(
            "changes:{}:{company}:{}:{}{view}{}",
            ctx.tenant,
            self.since,
            self.filter(),
            self.end_key()
        )
    }
    pub fn review_scope(&self, ctx: &TenantScope, company: &str) -> Result<String, Problem> {
        let since = timestamp(&self.since).ok_or(Problem::Internal)?;
        Ok(format!(
            "change-review:{}:{}:{company}:{since}:{}{}",
            ctx.tenant,
            ctx.user,
            self.filter(),
            self.end_key()
        ))
    }
}
pub(super) fn timestamp(s: &str) -> Option<String> {
    // The API accepts ISO local time to the minute or finer, with an explicit UTC offset.
    let (date, time) = s.split_once('T')?;
    if !input::iso_date(date) {
        return None;
    }
    let zone = time.find(['Z', '+', '-'])?;
    let (clock, offset) = time.split_at(zone);
    if (clock.len() != 5 && (clock.len() < 8 || clock.as_bytes().get(5) != Some(&b':')))
        || clock
            .as_bytes()
            .get(6..8)
            .is_some_and(|s| s >= b"60".as_slice())
    {
        return None;
    }
    let clock = if clock.len() == 5 {
        format!("{clock}:00")
    } else {
        clock.into()
    };
    let dt = chrono::DateTime::parse_from_rfc3339(&format!("{date}T{clock}{offset}")).ok()?;
    Some(
        dt.to_utc()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    )
}
pub(super) fn string(
    obj: &Map<String, Value>,
    key: &str,
    max: usize,
    errors: &mut Vec<Value>,
) -> Option<String> {
    let v = obj.get(key);
    let Some(s) = v.and_then(Value::as_str) else {
        errors.push(issue(
            key,
            &format!("Invalid input: expected string, received {}", type_name(v)),
        ));
        return None;
    };
    if s.is_empty() {
        errors.push(issue(
            key,
            "Too small: expected string to have >=1 characters",
        ));
    }
    if s.encode_utf16().count() > max {
        errors.push(issue(
            key,
            &format!("Too big: expected string to have <={max} characters"),
        ));
    }
    Some(s.into())
}
pub(super) fn query_fields(raw: &str) -> Map<String, Value> {
    let mut fields = Map::new();
    for (key, value) in url::form_urlencoded::parse(raw.as_bytes()) {
        let v = fields.entry(key.into_owned()).or_insert(Value::Null);
        match v {
            Value::Array(a) => a.push(json!(value)),
            Value::Null => *v = json!(value),
            previous => *previous = json!([previous, value]),
        }
    }
    fields
}
