use super::{Client, Problem, Url, Value, github, json, provider_problem, valid_sha};
use crate::resources::repositories::provider_fields::{clipped, integer, reported_at};
use std::{
    collections::HashSet,
    time::{Duration, Instant},
};

pub(in crate::resources) struct Checks {
    pub head: String,
    pub runs: Vec<Value>,
    pub coverage: &'static str,
    pub total: Option<i64>,
}
impl Checks {
    pub fn unavailable(head: &str) -> Self {
        Self {
            head: head.into(),
            runs: vec![],
            coverage: "unavailable",
            total: None,
        }
    }
    pub fn status(&self) -> &'static str {
        let failed = self.runs.iter().any(|r| {
            matches!(
                r["conclusion"].as_str(),
                Some("failure" | "timed_out" | "cancelled" | "action_required" | "startup_failure")
            )
        });
        if self.coverage != "complete" {
            return if failed { "failure" } else { "incomplete" };
        }
        if self.runs.is_empty() {
            return "unknown";
        }
        if self.runs.iter().any(|r| r["status"] != "completed") {
            return "pending";
        }
        if failed {
            return "failure";
        }
        if self.runs.iter().all(|r| {
            matches!(
                r["conclusion"].as_str(),
                Some("success" | "skipped" | "neutral")
            )
        }) && self.runs.iter().any(|r| r["conclusion"] == "success")
        {
            "success"
        } else {
            "neutral"
        }
    }
}

fn run_id(v: &Value) -> Option<String> {
    if v.is_number() {
        Some(aicos_js_json::stringify::ordinary(v))
    } else {
        v.as_str().filter(|s| !s.is_empty()).map(str::to_owned)
    }
}
fn run(c: &Value, id: Option<String>) -> Value {
    let app = &c["app"];
    let app = integer(&app["id"]).filter(|n| *n > 0).map(|n| {
        let slug = app["slug"].as_str().filter(|s| {
            !s.is_empty()
                && s.len() <= 100
                && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        });
        json!({"id":n.to_string(),"slug":slug})
    });
    json!({"id":id, "name":clipped(&c["name"],200).unwrap_or_default(), "status":clipped(&c["status"],50).unwrap_or_else(||"unknown".into()),"conclusion":clipped(&c["conclusion"],50),"url":clipped(&c["html_url"],2000),"app":app,"startedAt":reported_at(&c["started_at"]),"completedAt":reported_at(&c["completed_at"])})
}
pub(in crate::resources) async fn read(
    client: &Client,
    repo: &Url,
    token: &str,
    head: &str,
) -> Result<Checks, Problem> {
    if !valid_sha(head) {
        return Err(Problem::ResourceConflict(
            "GitHub refused the request: invalid sha",
        ));
    }
    let start = Instant::now();
    let mut result = Checks {
        head: head.into(),
        runs: vec![],
        coverage: "complete",
        total: None,
    };
    let mut seen = HashSet::new();
    let mut listed = 0;
    for page in 1.. {
        if page > 10 || (page > 1 && start.elapsed() >= Duration::from_secs(20)) {
            result.coverage = "truncated";
            break;
        }
        let url = repo
            .join(&format!(
                "commits/{head}/check-runs?per_page=100&page={page}"
            ))
            .map_err(|_| Problem::Internal)?;
        let data = match github::request(client, url, token).await {
            Ok(data) => data,
            Err(e @ github::ReadError::Json) => return Err(provider_problem(e, token)),
            Err(e) if e.status() == 401 => return Err(provider_problem(e, token)),
            Err(_) => {
                result.coverage = "unavailable";
                break;
            }
        };
        let Some(page_runs) = data["check_runs"].as_array() else {
            result.coverage = "unavailable";
            break;
        };
        let total = integer(&data["total_count"]).filter(|n| *n >= 0);
        if page > 1 && total != result.total {
            result.coverage = "truncated";
        }
        result.total = total;
        listed += page_runs.len() as i64;
        for c in page_runs {
            if c["head_sha"].as_str().is_some_and(|sha| sha != head) {
                continue;
            }
            let id = run_id(&c["id"]);
            if id.as_ref().is_some_and(|id| !seen.insert(id.clone())) {
                result.coverage = "truncated";
                continue;
            }
            result.runs.push(run(c, id));
        }
        if page_runs.len() < 100 {
            if total.is_some_and(|n| listed < n) {
                result.coverage = "truncated";
            }
            break;
        }
        if total.is_some_and(|n| listed >= n) {
            break;
        }
    }
    Ok(result)
}
