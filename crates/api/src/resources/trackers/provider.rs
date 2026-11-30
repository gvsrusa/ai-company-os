use super::*;
use crate::resources::repositories::{github, provider_fields::reported_at};
use reqwest::{Method, Url};
use zeroize::Zeroizing;

pub(super) struct Repository {
    owner: String,
    name: String,
    reference: String,
}
pub(super) async fn repository(
    tx: &mut Tx,
    key: &str,
    company: &str,
) -> Result<Repository, Problem> {
    let row=sqlx::query("SELECT r.provider,r.owner_name,r.repo_name,c.credential_ref FROM repositories r
        LEFT JOIN connections c ON c.id=r.connection_id AND c.provider='github' AND c.status='active'
        WHERE r.id=$1::text::uuid AND r.company_id=$2::text::uuid")
        .bind(key).bind(company).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
    if row.try_get::<&str, _>("provider")? != "github" {
        return Err(Problem::ResourceConflict(
            "Only GitHub repositories have GitHub Issues.",
        ));
    }
    let reference: Option<String> = row.try_get("credential_ref")?;
    Ok(Repository {
        owner: row.try_get("owner_name")?,
        name: row.try_get("repo_name")?,
        reference: reference
            .filter(|s| !s.is_empty())
            .ok_or(Problem::ResourceConflict(
                "The repository has no active GitHub connection.",
            ))?,
    })
}

pub(super) struct Tracker {
    client: reqwest::Client,
    base: Url,
    token: Zeroizing<String>,
}
impl Repository {
    pub(super) async fn tracker(
        &self,
        app: &App,
        ctx: &mut TenantScope,
        company: &str,
    ) -> Result<Tracker, Problem> {
        let token = secrets::credential(app, ctx, company, Some(&self.reference), "the API")
            .await?
            .ok_or(Problem::Internal)?;
        let base = github::repository_url(&self.owner, &self.name)
            .map_err(|e| github::provider_problem(e, &token))?;
        let client = app.provider_http.clone().ok_or_else(|| {
            Problem::NotReadyDetail("GitHub is unavailable right now. Try again shortly.".into())
        })?;
        Ok(Tracker {
            client,
            base,
            token,
        })
    }
}
pub(super) struct Issue {
    pub number: i32,
    pub url: String,
    pub title: String,
    pub body: String,
    pub labels: Vec<String>,
    pub updated_at: String,
    pub state: String,
}

impl Tracker {
    pub(super) async fn issue(
        &self,
        method: Method,
        number: Option<i32>,
        body: Option<&Value>,
    ) -> Result<Issue, github::ReadError> {
        let path = number.map_or_else(|| "issues".into(), |n| format!("issues/{n}"));
        let url = self.base.join(&path).map_err(|_| github::ReadError::Json)?;
        let (data, _) = github::send_page(&self.client, url, &self.token, method, body).await?;
        if !data["pull_request"].is_null() {
            return Err(github::ReadError::Http(
                reqwest::StatusCode::UNPROCESSABLE_ENTITY,
                "the number names a pull request, not an issue".into(),
                false,
            ));
        }
        let bad = || {
            github::ReadError::Http(
                reqwest::StatusCode::BAD_GATEWAY,
                "GitHub returned an unexpected issue shape".into(),
                false,
            )
        };
        let labels = data["labels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|l| l.as_str().or_else(|| l["name"].as_str()))
            .map(str::to_owned)
            .collect();
        Ok(Issue {
            number: data["number"]
                .as_i64()
                .and_then(|n| i32::try_from(n).ok())
                .filter(|n| *n > 0)
                .ok_or_else(bad)?,
            url: data["html_url"].as_str().ok_or_else(bad)?.into(),
            title: data["title"].as_str().ok_or_else(bad)?.into(),
            body: data["body"].as_str().unwrap_or("").into(),
            state: data["state"]
                .as_str()
                .filter(|s| matches!(*s, "open" | "closed"))
                .ok_or_else(bad)?
                .into(),
            labels,
            updated_at: reported_at(&data["updated_at"]).ok_or_else(bad)?,
        })
    }
    pub(super) fn redact(&self, message: &str) -> String {
        connections::redact(message.to_owned(), &self.token)
    }
    pub(super) fn problem(&self, e: github::ReadError) -> Problem {
        github::provider_problem(e, &self.token)
    }
}
