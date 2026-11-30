use super::*;
pub(super) mod history;
pub(super) mod sync;
use crate::resources::repositories::github::{self, ReadError};
use chrono::{DateTime, Utc};
use reqwest::Url;
use std::{collections::HashSet, time::Instant};
use zeroize::Zeroizing;

pub(super) struct Repository {
    pub id: String,
    pub company: String,
    pub application: String,
    pub owner: String,
    pub name: String,
    token: Zeroizing<String>,
}
impl Repository {
    async fn attempt(
        &self,
        app: &App,
        revision: &str,
        id: u64,
        attempt: i32,
    ) -> Result<AttemptRead, ReadError> {
        if id > 9_007_199_254_740_991 || !(1..=1_000_000).contains(&attempt) {
            return Err(ReadError::Json);
        }
        let url = self.url(revision, &format!("actions/runs/{id}/attempts/{attempt}"))?;
        let v = self.read(app, url).await?;
        let display = |field: &str| match &v[field] {
            Value::Null => "unknown".into(),
            Value::String(s) => s.clone(),
            Value::Object(_) => "[object Object]".into(),
            other => other.to_string(),
        };
        let mismatch = if integer(&v["id"]) != Some(id) {
            Some(format!(
                "GitHub answered for run {}, not run {id}",
                display("id")
            ))
        } else if integer(&v["run_attempt"]) != Some(attempt as u64) {
            Some(format!(
                "GitHub answered with attempt {}, not attempt {attempt}",
                display("run_attempt")
            ))
        } else if v["head_sha"] != revision {
            Some(format!(
                "the attempt ran on {}, not {revision}",
                v["head_sha"]
                    .as_str()
                    .map(|s| clip(s, 40))
                    .unwrap_or_else(|| "an unknown revision".into())
            ))
        } else {
            let expected = format!("{}/{}", self.owner, self.name);
            let name = v["repository"]["full_name"].as_str();
            (!name.is_some_and(|s| s.eq_ignore_ascii_case(&expected))).then(|| {
                format!(
                    "the attempt belongs to {}, not {expected}",
                    name.map(|s| clip(s, 200))
                        .unwrap_or_else(|| "an unnamed repository".into())
                )
            })
        };
        match mismatch {
            Some(m) => Ok(AttemptRead::Mismatch(m)),
            None => Run::parse(&v).map(AttemptRead::Run).ok_or(ReadError::Json),
        }
    }
    pub async fn load(app: &App, ctx: &mut TenantScope, id: &str) -> Result<Self, Problem> {
        let row=sqlx::query("SELECT r.provider,r.company_id::text,r.application_id::text,r.owner_name,r.repo_name,c.credential_ref FROM repositories r
            LEFT JOIN connections c ON c.id=r.connection_id AND c.provider='github' AND c.status='active' WHERE r.id=$1::text::uuid")
            .bind(id).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
        if row.try_get::<&str, _>("provider")? != "github" {
            return Err(Problem::ResourceConflict(
                "This repository has no CI workflow runs to read (local git repositories do not offer the workflow_runs capability).",
            ));
        }
        let reference = row
            .try_get::<Option<&str>, _>("credential_ref")?
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                Problem::CodedConflict(
                    "integration_not_connected",
                    "The repository has no active GitHub connection.".into(),
                    None,
                )
            })?;
        let company: String = row.try_get("company_id")?;
        let token = secrets::credential(app, ctx, &company, Some(reference), "the API")
            .await?
            .ok_or(Problem::Internal)?;
        Ok(Self {
            id: id.into(),
            company,
            application: row.try_get("application_id")?,
            owner: row.try_get("owner_name")?,
            name: row.try_get("repo_name")?,
            token,
        })
    }
    fn url(&self, revision: &str, route: &str) -> Result<Url, ReadError> {
        let root = github::repository_url(&self.owner, &self.name)?;
        if !build_input::hex(revision, 40) {
            return Err(ReadError::Http(
                reqwest::StatusCode::BAD_REQUEST,
                "invalid sha".into(),
                false,
            ));
        }
        root.join(route).map_err(|_| ReadError::Json)
    }
    pub fn clean(&self, message: String, max: usize) -> String {
        clip(&connections::redact(message, &self.token), max)
    }
    pub(super) async fn read(&self, app: &App, url: Url) -> Result<Value, ReadError> {
        github::request(
            app.provider_http.as_ref().ok_or(ReadError::Temporary)?,
            url,
            &self.token,
        )
        .await
    }
    pub async fn list(
        &self,
        app: &App,
        revision: &str,
        max_pages: usize,
        deadline: Instant,
    ) -> Result<Listing, ReadError> {
        let root = self.url(revision, "actions/runs")?;
        let mut listing = Listing::default();
        let mut seen = HashSet::new();
        let mut total = None;
        for number in 1.. {
            if number > max_pages || (number > 1 && Instant::now() >= deadline) {
                let pages = listing.pages;
                let suffix = if pages == 1 { "" } else { "s" };
                listing.reason = Some(format!(
                    "stopped after {pages} page{suffix} without reaching the end of the listing"
                ));
                break;
            }
            let mut url = root.clone();
            url.query_pairs_mut()
                .append_pair("head_sha", revision)
                .append_pair("per_page", "100")
                .append_pair("page", &number.to_string());
            let page = match self.read(app, url).await {
                Ok(v) => v,
                Err(e) if number > 1 && e.status() != 401 && !matches!(e, ReadError::Json) => {
                    listing.reason =
                        Some(format!("page {number} could not be read: {}", e.message()));
                    break;
                }
                Err(e) => return Err(e),
            };
            let Some(items) = page["workflow_runs"].as_array() else {
                listing.reason = Some(format!("page {number} had no workflow_runs list"));
                break;
            };
            total = integer(&page["total_count"]).or(total);
            listing.pages = number;
            for item in items {
                let Some(run) = Run::parse(item) else {
                    listing.reason = Some(format!("page {number} held a malformed run"));
                    return Ok(listing);
                };
                if !seen.insert((run.id, run.attempt)) {
                    listing.reason = Some(format!(
                        "run {} appeared on two pages (the listing shifted while it was read)",
                        run.id
                    ));
                    return Ok(listing);
                }
                if run.revision == revision {
                    listing.runs.push(run);
                }
            }
            if items.len() < 100 || total.is_some_and(|n| (seen.len() as u64) >= n) {
                break;
            }
        }
        Ok(listing)
    }
}
enum AttemptRead {
    Run(Run),
    Mismatch(String),
}

#[derive(Default)]
pub(super) struct Listing {
    pub pages: usize,
    pub runs: Vec<Run>,
    pub reason: Option<String>,
}
impl Listing {
    pub fn coverage(&self) -> &'static str {
        if self.reason.is_none() {
            "complete"
        } else if self.pages > 0 {
            "partial"
        } else {
            "unavailable"
        }
    }
}

pub(super) struct Run {
    pub id: u64,
    pub attempt: i32,
    pub revision: String,
    pub name: Option<String>,
    pub status: String,
    pub conclusion: Option<String>,
    pub url: Option<String>,
    pub started: Option<DateTime<Utc>>,
    pub updated: Option<DateTime<Utc>>,
}
fn integer(v: &Value) -> Option<u64> {
    v.as_f64()
        .filter(|v| v.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(v))
        .map(|v| v as u64)
}
pub(super) fn clip(s: &str, max: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(max).collect::<Vec<_>>())
}
impl Run {
    fn parse(v: &Value) -> Option<Self> {
        let id = integer(&v["id"]).filter(|n| *n > 0)?;
        let attempt = integer(&v["run_attempt"]).filter(|n| (1..=1_000_000).contains(n))? as i32;
        let text = |k: &str| v[k].as_str().map(str::to_owned);
        let date = |k: &str| {
            v[k].as_str()
                .filter(|s| s.len() <= 40)
                .and_then(aicos_stop_reports::report_timestamp_millis)
                .and_then(DateTime::from_timestamp_millis)
        };
        Some(Self {
            id,
            attempt,
            revision: text("head_sha")?,
            name: text("name"),
            status: text("status").unwrap_or_else(|| "queued".into()),
            conclusion: text("conclusion"),
            url: text("html_url"),
            started: date("run_started_at"),
            updated: date("updated_at"),
        })
    }
    fn build_status(&self) -> &'static str {
        match self.status.as_str() {
            "in_progress" => "in_progress",
            "completed" => match self.conclusion.as_deref() {
                Some("success") => "succeeded",
                Some("cancelled" | "skipped" | "stale") => "cancelled",
                _ => "failed",
            },
            _ => "queued",
        }
    }
    pub async fn store(
        &self,
        tx: &mut Tx,
        user: &str,
        tenant: &str,
        repo: &Repository,
        observed: DateTime<Utc>,
    ) -> Result<(String, &'static str), Problem> {
        let status = self.build_status();
        let finish = if matches!(status, "queued" | "in_progress") {
            None
        } else {
            Some(
                self.updated
                    .unwrap_or(observed)
                    .max(self.started.unwrap_or(DateTime::<Utc>::MIN_UTC)),
            )
        };
        let id = self.id.to_string();
        let url = self
            .url
            .as_deref()
            .filter(|s| {
                s.strip_prefix("http://")
                    .or_else(|| s.strip_prefix("https://"))
                    .is_some_and(|s| !s.is_empty() && !s.chars().any(input::js_whitespace))
            })
            .map(|s| clip(s, 500));
        let name = self
            .name
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|s| clip(s, 200));
        let conclusion = self
            .conclusion
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|s| clip(s, 50));
        sqlx::query("SELECT build_run_lock($1::text::uuid,$2)")
            .bind(&repo.id)
            .bind(&id)
            .execute(&mut **tx)
            .await?;
        let row=sqlx::query("SELECT id::text,status,conclusion,run_attempt IS NULL AS legacy FROM builds WHERE repository_id=$1::text::uuid AND source='github_actions' AND external_id=$2
            AND (run_attempt=$3 OR (run_attempt IS NULL AND (date_trunc('milliseconds',started_at)=$4::timestamptz OR ($3=1 AND (started_at IS NULL OR $4 IS NULL)))))
            ORDER BY run_attempt NULLS LAST,created_at LIMIT 1").bind(&repo.id).bind(&id).bind(self.attempt).bind(self.started).fetch_optional(&mut **tx).await?;
        if let Some(row) = row {
            let build: String = row.try_get("id")?;
            let legacy: bool = row.try_get("legacy")?;
            if legacy {
                sqlx::query("UPDATE builds SET run_attempt=$2 WHERE id=$1::text::uuid")
                    .bind(&build)
                    .bind(self.attempt)
                    .execute(&mut **tx)
                    .await?;
            }
            let previous: &str = row.try_get("status")?;
            let same = previous == status
                && row.try_get::<Option<&str>, _>("conclusion")? == self.conclusion.as_deref();
            if matches!(previous, "succeeded" | "cancelled" | "failed")
                || (previous == "in_progress" && status == "queued")
                || same
            {
                return Ok((build, if legacy { "updated" } else { "unchanged" }));
            }
            sqlx::query("UPDATE builds SET status=$2,conclusion=$3,url=$4,name=$5,started_at=$6,finished_at=$7 WHERE id=$1::text::uuid")
                .bind(&build).bind(status).bind(conclusion).bind(url).bind(name).bind(self.started).bind(finish).execute(&mut **tx).await?;
            return Ok((build, "updated"));
        }
        let build=sqlx::query_scalar("INSERT INTO builds(tenant_id,company_id,application_id,repository_id,revision,source,external_id,run_attempt,name,status,conclusion,url,started_at,finished_at,recorded_by)
            VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,'github_actions',$6,$7,$8,$9,$10,$11,$12,$13,$14::text::uuid) RETURNING id::text")
            .bind(tenant).bind(&repo.company).bind(&repo.application).bind(&repo.id).bind(&self.revision).bind(id).bind(self.attempt).bind(name).bind(status).bind(conclusion).bind(url)
            .bind(self.started).bind(finish).bind(user).fetch_one(&mut **tx).await?;
        Ok((build, "recorded"))
    }
}
