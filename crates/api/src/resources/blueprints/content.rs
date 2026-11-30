//! Version-one blueprint contract, including the defaults used when reading older captures.
use super::*;
use regex::Regex;
use serde::{Deserialize, Deserializer, Serialize};
use std::{collections::HashSet, sync::LazyLock};

pub(super) const BUILTIN: &[&str] = &[
    "catalog_search",
    "task_details",
    "workspace_list",
    "workspace_read",
    "workspace_write",
    "run_tests",
    "submit_design_concept",
    "knowledge_search",
    "request_pull_request_merge",
];
const ACTIONS: &[&str] = &[
    "pull_request.merge",
    "http.write",
    "mcp.call",
    "data.export",
    "deployment.promote",
    "architecture.reuse",
    "contract.retire_exception",
    "change.implement",
];
static KEY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z_]+:[A-Za-z0-9._:/-]{1,280}$").unwrap());
static SLUG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{2,62}$").unwrap());
static ROUTE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9-]+:[A-Za-z0-9._:/-]{1,100}$").unwrap());

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    Option::deserialize(d)
}
// PostgreSQL JSONB can spell a whole number as 1.0 in an older capture.
fn integer<'de, D: Deserializer<'de>, T: TryFrom<u64>>(d: D) -> Result<T, D::Error> {
    use serde::de::Error;
    let n = serde_json::Number::deserialize(d)?;
    let value = n
        .as_u64()
        .or_else(|| {
            let f = n.as_f64()?;
            (f.is_finite() && f.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&f))
                .then_some(f as u64)
        })
        .ok_or_else(|| D::Error::custom("expected a nonnegative integer"))?;
    T::try_from(value).map_err(|_| D::Error::custom("blueprint integer exceeds supported range"))
}
fn default_cost() -> u64 {
    1_000_000
}
fn ordered() -> String {
    "ordered".into()
}
fn none() -> String {
    "none".into()
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Content {
    #[serde(deserialize_with = "integer")]
    pub(super) format: u8,
    pub(super) departments: Vec<Department>,
    pub(super) agents: Vec<Agent>,
    #[serde(deserialize_with = "present")]
    pub(super) execution_policy: Option<Execution>,
    pub(super) approval_policies: Vec<Approval>,
    pub(super) projects: Vec<Project>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Department {
    pub(super) key: String,
    pub(super) slug: String,
    pub(super) name: String,
    #[serde(deserialize_with = "present")]
    pub(super) parent_key: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Agent {
    pub(super) key: String,
    pub(super) slug: String,
    pub(super) name: String,
    pub(super) role_title: String,
    pub(super) instructions: String,
    pub(super) allowed_tools: Vec<String>,
    pub(super) model_routes: Vec<String>,
    pub(super) design_role: String,
    #[serde(deserialize_with = "present")]
    pub(super) department_key: Option<String>,
    #[serde(deserialize_with = "present")]
    pub(super) reports_to_key: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Execution {
    pub(super) allowed_tools: Vec<String>,
    pub(super) allowed_model_routes: Vec<String>,
    #[serde(deserialize_with = "integer")]
    pub(super) max_steps: u64,
    #[serde(deserialize_with = "integer")]
    pub(super) max_tool_calls: u64,
    #[serde(deserialize_with = "integer")]
    pub(super) max_total_tokens: u64,
    #[serde(deserialize_with = "integer")]
    pub(super) max_duration_seconds: u64,
    #[serde(default = "default_cost")]
    #[serde(deserialize_with = "integer")]
    pub(super) max_cost_micros: u64,
    #[serde(default = "ordered")]
    pub(super) routing: String,
    #[serde(default = "none")]
    pub(super) sandbox_network: String,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Approval {
    pub(super) action: String,
    #[serde(deserialize_with = "integer")]
    pub(super) required_approvals: u64,
    pub(super) approver_role: String,
    #[serde(deserialize_with = "integer")]
    pub(super) expires_after_hours: u64,
    #[serde(deserialize_with = "present")]
    pub(super) gated_environments: Option<Vec<String>>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Project {
    pub(super) key: String,
    pub(super) slug: String,
    pub(super) name: String,
    pub(super) description: String,
    pub(super) requirements: Vec<Requirement>,
    pub(super) tasks: Vec<Task>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Requirement {
    pub(super) key: String,
    pub(super) statement: String,
    pub(super) rationale: String,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Task {
    pub(super) key: String,
    pub(super) title: String,
    pub(super) description: String,
    pub(super) acceptance_criteria: Vec<String>,
}

fn bounded(value: &str, max: usize) -> bool {
    value.chars().count() <= max
}
fn trimmed(value: &mut String, max: usize) -> bool {
    let trimmed = value.trim_matches(input::js_whitespace);
    if trimmed.is_empty() || !bounded(trimmed, max) {
        return false;
    }
    if trimmed.len() != value.len() {
        *value = trimmed.to_string();
    }
    true
}
fn named(key: &str, slug: &str, name: &mut String) -> bool {
    KEY.is_match(key) && SLUG.is_match(slug) && trimmed(name, 200)
}
fn tools(items: &[String]) -> bool {
    items.len() <= 30 && items.iter().all(|s| BUILTIN.contains(&s.as_str()))
}
fn routes(items: &[String], max: usize) -> bool {
    (1..=max).contains(&items.len()) && items.iter().all(|s| ROUTE.is_match(s))
}
impl Execution {
    fn valid(&self) -> bool {
        tools(&self.allowed_tools)
            && routes(&self.allowed_model_routes, 10)
            && (1..=50).contains(&self.max_steps)
            && self.max_tool_calls <= 100
            && (1000..=2_000_000).contains(&self.max_total_tokens)
            && (10..=7200).contains(&self.max_duration_seconds)
            && self.max_cost_micros <= 1_000_000_000_000
            && matches!(self.routing.as_str(), "ordered" | "observed")
            && self.sandbox_network == "none"
    }
}
impl Agent {
    fn validate(&mut self) -> bool {
        named(&self.key, &self.slug, &mut self.name)
            && trimmed(&mut self.role_title, 200)
            && trimmed(&mut self.instructions, 20000)
            && tools(&self.allowed_tools)
            && routes(&self.model_routes, 5)
            && self.model_routes.iter().collect::<HashSet<_>>().len() == self.model_routes.len()
            && matches!(
                self.design_role.as_str(),
                "none" | "creative_director" | "product_designer"
            )
            && self.department_key.as_ref().is_none_or(|s| KEY.is_match(s))
            && self.reports_to_key.as_ref().is_none_or(|s| KEY.is_match(s))
    }
}
impl Project {
    fn validate(&mut self) -> bool {
        named(&self.key, &self.slug, &mut self.name)
            && bounded(&self.description, 2000)
            && self.requirements.len() <= 200
            && self.tasks.len() <= 200
            && self.requirements.iter_mut().all(|r| {
                KEY.is_match(&r.key)
                    && trimmed(&mut r.statement, 2000)
                    && bounded(&r.rationale, 5000)
            })
            && self.tasks.iter_mut().all(|t| {
                KEY.is_match(&t.key)
                    && trimmed(&mut t.title, 300)
                    && bounded(&t.description, 10000)
                    && t.acceptance_criteria.len() <= 20
                    && t.acceptance_criteria.iter_mut().all(|s| trimmed(s, 500))
            })
    }
}
impl Content {
    pub(super) fn parse(raw: &str) -> Result<Self, Problem> {
        let mut c: Self = serde_json::from_str(raw).map_err(|_| Problem::Internal)?;
        let valid = c.format == 1
            && c.departments.len() <= 200
            && c.agents.len() <= 200
            && c.projects.len() <= 100
            && c.approval_policies.len() <= ACTIONS.len()
            && c.departments.iter_mut().all(|d| {
                named(&d.key, &d.slug, &mut d.name)
                    && d.parent_key.as_ref().is_none_or(|s| KEY.is_match(s))
            })
            && c.agents.iter_mut().all(Agent::validate)
            && c.projects.iter_mut().all(Project::validate)
            && c.execution_policy.as_ref().is_none_or(Execution::valid)
            && c.approval_policies.iter().all(|p| {
                ACTIONS.contains(&p.action.as_str())
                    && (1..=3).contains(&p.required_approvals)
                    && matches!(p.approver_role.as_str(), "owner" | "admin" | "member")
                    && (1..=720).contains(&p.expires_after_hours)
                    && p.gated_environments.as_ref().is_none_or(|envs| {
                        !envs.is_empty()
                            && envs.iter().all(|s| {
                                matches!(s.as_str(), "development" | "staging" | "production")
                            })
                    })
            });
        valid.then_some(c).ok_or(Problem::Internal)
    }
    pub(super) fn counts(&self) -> Value {
        json!({"departments":self.departments.len(),"agents":self.agents.len(),"projects":self.projects.len(),
            "requirements":self.projects.iter().map(|p|p.requirements.len()).sum::<usize>(),
            "tasks":self.projects.iter().map(|p|p.tasks.len()).sum::<usize>(),
            "approvalPolicies":self.approval_policies.len(),"executionPolicy":self.execution_policy.is_some()})
    }
}
