use super::*;
use crate::tenants::issue;

pub(super) struct Filters {
    pub q: String,
    pub project: Option<String>,
    pub company: Option<String>,
    pub repository: Option<String>,
    pub status: Option<String>,
    pub last: Option<String>,
    pub severity: Option<String>,
    pub cursor: Option<String>,
    pub limit: usize,
}

impl Filters {
    pub(super) fn parse(raw: &str, kind: Kind) -> Result<Self, Problem> {
        let fields = query::fields(raw);
        let mut errors = Vec::new();
        let mut typed = true;
        let mut keys = vec!["q", "cursor", "limit"];
        let text = |k: &str| fields.get(k).and_then(Value::as_str);
        let q = text("q").unwrap_or("").trim_matches(input::js_whitespace);
        let required = matches!(kind, Kind::Questions | Kind::Files);
        let max = if kind == Kind::Files { 1024 } else { 200 };
        if fields.contains_key("q") && text("q").is_none() {
            errors.push(issue("q", "Invalid input: expected string, received array"));
            typed = false;
        } else if required && !fields.contains_key("q") {
            errors.push(issue(
                "q",
                "Invalid input: expected string, received undefined",
            ));
            typed = false;
        } else if required && q.chars().count() < 2 {
            errors.push(issue(
                "q",
                "Too small: expected string to have >=2 characters",
            ));
        } else if q.chars().count() > max {
            errors.push(issue(
                "q",
                &format!("Too big: expected string to have <={max} characters"),
            ));
        }
        let mut uuid = |key: &'static str, enabled: bool| {
            if !enabled {
                return None;
            }
            keys.push(key);
            if fields.contains_key(key) {
                match text(key) {
                    None => {
                        typed = false;
                        errors.push(issue(key, "Invalid input: expected string, received array"));
                    }
                    Some(s) if !valid_dto_uuid(s) => errors.push(issue(key, "Invalid UUID")),
                    _ => {}
                }
            }
            text(key).map(String::from)
        };
        let project = uuid("projectId", matches!(kind, Kind::Files | Kind::Questions));
        let repository = uuid("repositoryId", kind == Kind::Files);
        let company = uuid("companyId", kind == Kind::Signals);
        let mut choice = |key: &'static str, options: &[&str]| {
            if options.is_empty() {
                return None;
            }
            keys.push(key);
            if fields.contains_key(key) && !text(key).is_some_and(|s| options.contains(&s)) {
                let expected = options
                    .iter()
                    .map(|s| json!(s).to_string())
                    .collect::<Vec<_>>()
                    .join("|");
                errors.push(issue(
                    key,
                    &format!("Invalid option: expected one of {expected}"),
                ));
                typed = false;
            }
            text(key).map(String::from)
        };
        let status = choice(
            "status",
            match kind {
                Kind::Requirements => &["draft", "agreed", "superseded"],
                Kind::Questions => &["open", "answered", "withdrawn", "ended"],
                Kind::Signals => &["open", "closed"],
                Kind::Files => &[],
            },
        );
        let severity = choice(
            "severity",
            if kind == Kind::Signals {
                &["critical", "high", "medium", "low", "info"]
            } else {
                &[]
            },
        );
        let last = choice(
            "last",
            if kind == Kind::Files {
                &["written", "deleted"]
            } else {
                &[]
            },
        );
        let cursor = text("cursor");
        if fields.contains_key("cursor") {
            let max = if kind == Kind::Files { 1024 } else { 512 };
            match cursor {
                None => {
                    typed = false;
                    errors.push(issue(
                        "cursor",
                        "Invalid input: expected string, received array",
                    ));
                }
                Some("") => errors.push(issue(
                    "cursor",
                    "Too small: expected string to have >=1 characters",
                )),
                Some(s) if s.chars().count() > max => errors.push(issue(
                    "cursor",
                    &format!("Too big: expected string to have <={max} characters"),
                )),
                _ => {}
            }
        }
        let limit = query::integer(
            &fields,
            "limit",
            20,
            1,
            Some(if kind == Kind::Requirements { 50 } else { 25 }),
            &mut errors,
        );
        let refinable = typed
            && !errors.iter().any(|e| {
                e["path"] == "limit"
                    && e["message"]
                        .as_str()
                        .is_some_and(|s| s.starts_with("Invalid input"))
            })
            && fields.keys().all(|k| keys.contains(&k.as_str()));
        input::check_keys(&fields, &keys, &mut errors);
        if refinable {
            if kind == Kind::Signals {
                if q.encode_utf16().count() == 1 {
                    errors.push(issue("q", "needs at least two characters"));
                } else if q.is_empty()
                    && company.is_none()
                    && status.is_none()
                    && severity.is_none()
                {
                    errors.push(issue("q", "give text or a filter"));
                }
            } else if project.is_some() && repository.is_some() {
                errors.push(issue(
                    "repositoryId",
                    "give a project or a repository, not both",
                ));
            }
        }
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        Ok(Self {
            q: q.into(),
            project,
            repository,
            company,
            status,
            last,
            severity,
            cursor: cursor.map(Into::into),
            limit: limit as usize,
        })
    }
}
