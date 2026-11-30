use super::*;
use crate::resources::repositories::github::{self, ReadError};
use reqwest::{Client, Url};
use std::{
    collections::HashSet,
    time::{Duration, Instant},
};

pub(super) struct GitHub<'a> {
    pub client: &'a Client,
    pub root: Url,
    pub token: zeroize::Zeroizing<String>,
}
pub(super) struct Deployment {
    pub id: String,
    pub url: Option<String>,
    pub found: bool,
}
enum Lookup {
    Absent,
    Found(Deployment),
    Incomplete(String, Option<String>),
    Conflict(String),
}
fn shown(v: Option<&Value>, length: usize) -> String {
    let s = match v {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(v) => v.to_string(),
    };
    workflow_runs::clip(&s, length)
}
fn same_repo(url: Option<&str>, root: &Url) -> bool {
    let Some(url) = url else { return true };
    let Ok(url) = Url::parse(url) else {
        return false;
    };
    let actual = url.path().to_ascii_lowercase();
    let expected = root.path().trim_end_matches('/').to_ascii_lowercase();
    actual == expected || actual.starts_with(&format!("{expected}/"))
}
fn external_url(d: &Value) -> Option<String> {
    d["url"]
        .as_str()
        .filter(|s| s.starts_with("https://") || s.starts_with("http://"))
        .map(|s| workflow_runs::clip(s, 500))
}
impl GitHub<'_> {
    async fn lookup(&self, d: &Value, url: &Url) -> Result<Lookup, ReadError> {
        let start = Instant::now();
        let mut seen = HashSet::new();
        let mut matches = Vec::new();
        let mut bad = None;
        let mut problem = None;
        'pages: for page in 1.. {
            if page > 10 || (page > 1 && start.elapsed() >= Duration::from_secs(20)) {
                let pages = page - 1;
                let suffix = if pages == 1 { "" } else { "s" };
                problem = Some(format!(
                    "stopped after {pages} page{suffix} without reaching the end of the listing"
                ));
                break;
            }
            let mut url = url.clone();
            url.query_pairs_mut()
                .append_pair("sha", d["revision"].as_str().ok_or(ReadError::Json)?)
                .append_pair(
                    "environment",
                    d["environment"].as_str().ok_or(ReadError::Json)?,
                )
                .append_pair("per_page", "100")
                .append_pair("page", &page.to_string());
            let list = match github::request(self.client, url, &self.token).await {
                Ok(v) => v,
                Err(e) if e.status() != 401 && !matches!(e, ReadError::Json) => {
                    problem = Some(format!("page {page} failed: {}", e.message()));
                    break;
                }
                Err(e) => return Err(e),
            };
            let Some(rows) = list.as_array() else {
                problem = Some(format!("page {page} was not a list"));
                break;
            };
            for row in rows {
                let Some(id) = row["id"].as_u64().map(|id| id.to_string()) else {
                    problem = Some(format!("page {page} held a malformed entry"));
                    break 'pages;
                };
                if !seen.insert(id.clone()) {
                    problem = Some(format!(
                        "deployment {id} appeared on two pages (the listing shifted while it was read)"
                    ));
                    break 'pages;
                }
                let nested;
                let payload = if let Some(s) = row["payload"].as_str() {
                    nested = serde_json::from_str::<Value>(s).unwrap_or_default();
                    &nested
                } else {
                    &row["payload"]
                };
                if payload["aicosDeploymentId"] != d["id"] {
                    continue;
                }
                let repo_url = row
                    .get("repository_url")
                    .filter(|v| !v.is_null())
                    .or(row.get("url"))
                    .and_then(Value::as_str);
                let mismatch = if !same_repo(repo_url, &self.root) {
                    Some("another repository".to_string())
                } else if row["environment"] != d["environment"] {
                    Some(format!("environment {}", shown(row.get("environment"), 50)))
                } else if row["sha"] != d["revision"] {
                    Some(format!("revision {}", shown(row.get("sha"), 12)))
                } else if payload["artifactDigest"] != d["artifactDigest"] {
                    Some(format!(
                        "artifact {}",
                        shown(payload.get("artifactDigest"), 19)
                    ))
                } else {
                    None
                };
                if let Some(reason) = mismatch
                    && bad.is_none()
                {
                    bad = Some(format!(
                        "GitHub deployment {id} names this platform deployment but records {reason}"
                    ))
                }
                matches.push(Deployment {
                    id,
                    url: external_url(row),
                    found: true,
                });
            }
            if rows.len() < 100 {
                break;
            }
        }
        if let Some(m) = bad {
            return Ok(Lookup::Conflict(m));
        }
        if matches.len() > 1 {
            return Ok(Lookup::Conflict(format!(
                "GitHub holds {} deployments for this platform deployment ({})",
                matches.len(),
                matches
                    .iter()
                    .map(|d| d.id.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            )));
        }
        let prior = matches.pop();
        Ok(match (problem, prior) {
            (Some(reason), prior) => Lookup::Incomplete(reason, prior.map(|d| d.id)),
            (None, Some(d)) => Lookup::Found(d),
            (None, None) => Lookup::Absent,
        })
    }
    pub(super) async fn record(&self, d: &Value) -> Result<Result<Deployment, String>, Problem> {
        let url = self
            .root
            .join("deployments")
            .map_err(|_| Problem::Internal)?;
        let lookup = self.lookup(d, &url).await.map_err(|e| {
            if matches!(e, ReadError::Json) {
                Problem::Internal
            } else {
                Problem::NotReadyDetail(
                    "GitHub could not list existing deployments right now. Try again shortly."
                        .into(),
                )
            }
        })?;
        let revision = str_field(d, "revision")?;
        let env = str_field(d, "environment")?;
        let clean = |s: String, max: usize| {
            workflow_runs::clip(&s.replace(self.token.as_str(), "[REDACTED]"), max)
        };
        match lookup {
            Lookup::Found(d) => return Ok(Ok(d)),
            Lookup::Incomplete(reason, Some(candidate)) => {
                return Err(Problem::NotReadyDetail(clean(
                    format!(
                        "GitHub deployment {candidate} matches this deployment, but the listing could not be read completely ({reason}), so another record may also match. Nothing was attached or created; try again shortly."
                    ),
                    500,
                )));
            }
            Lookup::Incomplete(reason, None) => {
                return Err(Problem::NotReadyDetail(clean(
                    format!(
                        "GitHub could not list existing deployments completely ({reason}), so a new one is not created. Try again shortly."
                    ),
                    500,
                )));
            }
            Lookup::Conflict(reason) => {
                return Err(Problem::LifecycleConflict(clean(
                    format!(
                        "{reason}. Reconcile the GitHub deployments of {} in {env} (delete or correct the conflicting record), then promote again; nothing was created.",
                        &revision[..12]
                    ),
                    500,
                )));
            }
            Lookup::Absent => {}
        }
        let body = json!({"ref":revision,"environment":env,"description":format!("AI Company OS deployment {} of {}",&str_field(d,"id")?[..8],&str_field(d,"artifactDigest")?[..19]),"payload":{"aicosDeploymentId":d["id"],"artifactDigest":d["artifactDigest"]},"auto_merge":false,"production_environment":env=="production","transient_environment":false});
        let result = github::send_page(
            self.client,
            url,
            &self.token,
            reqwest::Method::POST,
            Some(&body),
        )
        .await;
        let reason = match result {
            Ok((row, _)) => {
                if let Some(id) = row["id"].as_u64()
                    && row["sha"] == revision
                {
                    return Ok(Ok(Deployment {
                        id: id.to_string(),
                        url: external_url(&row),
                        found: false,
                    }));
                }
                let message = row["message"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(|s| format!(": {}", workflow_runs::clip(s, 200)))
                    .unwrap_or_default();
                format!("GitHub did not create the deployment{message}")
            }
            Err(e) if e.transient() => {
                return Err(Problem::NotReadyDetail(
                    "GitHub is unavailable right now. Try again shortly.".into(),
                ));
            }
            Err(ReadError::Json) => return Err(Problem::Internal),
            Err(e) => e.message().into(),
        };
        Ok(Err(clean(
            format!("GitHub refused the deployment: {reason}"),
            2000,
        )))
    }
}
