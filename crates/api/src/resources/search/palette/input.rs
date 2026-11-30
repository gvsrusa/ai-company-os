use super::*;
use crate::tenants::issue;
use regex::Regex;
use std::sync::LazyLock;

pub(super) const KINDS: &[&str] = &[
    "company",
    "project",
    "objective",
    "task",
    "application",
    "interface",
    "approval",
    "deployment",
    "run",
    "build",
    "knowledge",
    "requirement",
    "pull_request",
    "capability_request",
    "plan_draft",
    "signal",
    "issue",
];
const SCOPED: &[&str] = &[
    "task",
    "requirement",
    "pull_request",
    "knowledge",
    "capability_request",
    "run",
    "issue",
];
pub(super) struct Reference {
    pub via: &'static str,
    pub issue: bool,
    pub owner: Option<String>,
    pub repo: Option<String>,
    pub number: i32,
    pub normalized: String,
}
fn reference(q: &str) -> Option<Reference> {
    static PATTERNS: LazyLock<Vec<(Regex, &str, bool)>> = LazyLock::new(|| {
        let owner = r"([A-Za-z0-9][A-Za-z0-9-]{0,38})";
        let repo = r"([A-Za-z0-9._-]{1,100})";
        let n = r"([1-9][0-9]{0,9})";
        [(format!(r"^(?i:https://(?:www\.)?github\.com/{owner}/{repo}/pull/{n}(?:/(?:files|commits|checks))?/?(?:[?#].*)?)$"),"url",false),
         (format!("^{owner}/{repo}#{n}$"),"reference",false),
         (format!(r"^(?i:https://(?:www\.)?github\.com/{owner}/{repo}/issues/{n}/?(?:[?#].*)?)$"),"url",true)].into_iter().map(|(pat,via,issue)|(Regex::new(&pat).unwrap(),via,issue)).collect()
    });
    if let Some(n) = q
        .strip_prefix('#')
        .filter(|s| !s.starts_with('0') && !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
    {
        return Some(Reference {
            via: "number",
            issue: false,
            owner: None,
            repo: None,
            number: n.parse().ok()?,
            normalized: q.into(),
        });
    }
    for (re, via, issue) in PATTERNS.iter() {
        if let Some(m) = re.captures(q) {
            let owner = m[1].to_ascii_lowercase();
            let repo = m[2].to_ascii_lowercase();
            if repo == "." || repo == ".." {
                return None;
            }
            let number = m[3].parse().ok()?;
            let normalized = if *issue {
                format!("{owner}/{repo}/issues/{number}")
            } else {
                format!("{owner}/{repo}#{number}")
            };
            return Some(Reference {
                via,
                issue: *issue,
                owner: Some(owner),
                repo: Some(repo),
                number,
                normalized,
            });
        }
    }
    None
}
pub(super) struct Query {
    pub q: String,
    pub kind: Option<String>,
    pub project: Option<String>,
    pub status: Option<String>,
    pub run_state: Option<String>,
    pub cursor: Option<String>,
    pub limit: usize,
    pub identifier: Option<&'static str>,
    pub reference: Option<Reference>,
}
fn validation(detail: &str, k: &str, why: &str) -> Problem {
    Problem::ValidationDetail(detail.into(), json!([issue(k, why)]))
}
impl Query {
    pub fn parse(raw: &str) -> Result<Self, Problem> {
        let m = query::fields(raw);
        let mut errors = Vec::new();
        let q = crate::resources::input::text(m.get("q"), "q", 2, 200, &mut errors);
        let choice = |k: &str, vals: &[&str], errors: &mut Vec<Value>| {
            let v = m.get(k)?;
            crate::resources::input::choice(k, Some(v), vals, errors);
            v.as_str().map(str::to_owned)
        };
        let kind = choice("kind", KINDS, &mut errors);
        let cursor = m.get("cursor").and_then(|v| match v.as_str() {
            Some(s) => {
                if s.is_empty() {
                    errors.push(issue(
                        "cursor",
                        "Too small: expected string to have >=1 characters",
                    ))
                }
                if s.encode_utf16().count() > 512 {
                    errors.push(issue(
                        "cursor",
                        "Too big: expected string to have <=512 characters",
                    ))
                }
                Some(s.to_owned())
            }
            None => {
                errors.push(issue(
                    "cursor",
                    "Invalid input: expected string, received array",
                ));
                None
            }
        });
        let limit = query::integer(&m, "limit", 20, 1, Some(25), &mut errors);
        let project = m
            .get("projectId")
            .and_then(|_| query::uuid(&m, "projectId", &mut errors))
            .map(str::to_owned);
        let status = choice("status", &["draft", "agreed", "superseded"], &mut errors);
        let run_state = choice(
            "runState",
            &["queued", "running", "succeeded", "failed", "cancelled"],
            &mut errors,
        );
        crate::resources::input::check_keys(
            &m,
            &[
                "q",
                "kind",
                "cursor",
                "limit",
                "projectId",
                "status",
                "runState",
            ],
            &mut errors,
        );
        if m.contains_key("q") && m["q"].is_null() {
            for e in &mut errors {
                if e["path"] == "q" {
                    e["message"] = json!("Invalid input: expected string, received array");
                }
            }
        }
        if !errors.is_empty() {
            return Err(crate::resources::input::invalid(errors));
        }
        if cursor.is_some() && kind.is_none() {
            return Err(validation(
                "Paging needs a kind.",
                "cursor",
                "requires kind",
            ));
        }
        if status.is_some() && kind.as_deref() != Some("requirement") {
            return Err(validation(
                "The status filter needs kind=requirement.",
                "status",
                "requires kind=requirement",
            ));
        }
        if project.is_some() && kind.as_deref().is_some_and(|k| !SCOPED.contains(&k)) {
            return Err(validation(
                "The project filter needs kind=task, requirement, pull_request, knowledge, capability_request, run or issue, or no kind.",
                "projectId",
                "requires kind=task, requirement, pull_request, knowledge, capability_request, run or issue",
            ));
        }
        if run_state.is_some() && (project.is_none() || kind.as_deref() != Some("run")) {
            return Err(validation(
                "The run state filter needs kind=run and a project.",
                "runState",
                "requires kind=run and projectId",
            ));
        }
        let q = q.ok_or(Problem::Internal)?.to_owned();
        let lower = q.to_lowercase();
        let identifier = if parsed_uuid(&lower).is_some() {
            Some("id")
        } else if lower.len() == 40 && lower.bytes().all(|b| b.is_ascii_hexdigit()) {
            Some("revision")
        } else if crate::resources::input::content_digest(&lower) {
            Some("digest")
        } else {
            None
        };
        let reference = reference(&q);
        Ok(Self {
            q,
            kind,
            project,
            status,
            run_state,
            cursor,
            limit: limit as usize,
            identifier,
            reference,
        })
    }
    pub fn scope(&self, tenant: &str) -> String {
        let text = self.reference.as_ref().map_or_else(
            || self.q.to_lowercase(),
            |r| format!("{}:{}", if r.issue { "issue" } else { "pr" }, r.normalized),
        );
        if self.kind.as_deref() == Some("requirement")
            && (self.project.is_some() || self.status.is_some())
        {
            format!(
                "search-requirement:{}",
                json!([tenant, self.q.to_lowercase(), self.project, self.status])
            )
        } else if self.project.is_some() {
            format!(
                "search-project:{}",
                json!([tenant, self.project, self.kind, text, self.run_state])
            )
        } else {
            format!(
                "search:{tenant}:{}:{text}",
                self.kind.as_deref().unwrap_or("undefined")
            )
        }
    }
    pub fn includes(&self, role: &str, k: &str) -> bool {
        if self.kind.as_deref().is_some_and(|kind| k != kind)
            || self.project.is_some() && !SCOPED.contains(&k)
        {
            return false;
        }
        let action = match k {
            "company" | "objective" | "plan_draft" => "company.read",
            "project" | "task" | "requirement" | "pull_request" | "signal" | "issue" => {
                "project.read"
            }
            "approval" => "approval.read",
            "run" => "run.read",
            "knowledge" => "knowledge.read",
            _ => "catalog.read",
        };
        if !aicos_authz::can(role, action) {
            return false;
        }
        if self.reference.as_ref().is_some_and(|r| r.issue) {
            return k == "issue";
        }
        let id = self.identifier;
        match k {
            "issue" => id == Some("id") || self.reference.as_ref().is_some_and(|r| r.via != "url"),
            "pull_request" => {
                self.reference.is_some() || id == Some("id") || id.is_none() && self.kind.is_some()
            }
            "run" => {
                id == Some("id")
                    || id.is_none() && self.reference.is_none() && self.project.is_some()
            }
            "plan_draft" => id == Some("id") || id.is_none() && self.kind.is_some(),
            "signal" => {
                id == Some("id") || id.is_none() && self.reference.is_none() && self.kind.is_some()
            }
            "build" => id.is_some(),
            "deployment" => true,
            _ => id.is_none() || id == Some("id"),
        }
    }
}
