use super::*;
use crate::resources::repositories::github::{self, ReadError};
use std::cmp::Ordering;

pub(super) async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    headers: HeaderMap,
    Path(key): Path<String>,
) -> Response {
    refresh(&app, &id, Reader::Human(&headers), &key)
        .await
        .map(write::versioned)
        .unwrap_or_else(|p| p.response(&id))
}
fn safe_url(v: &Value) -> Option<String> {
    v.as_str()
        .filter(|s| {
            s.strip_prefix("http://")
                .or_else(|| s.strip_prefix("https://"))
                .is_some_and(|rest| !rest.is_empty() && !rest.chars().any(input::js_whitespace))
        })
        .map(|s| workflow_runs::clip(s, 500))
}
fn newest(a: &Value, b: &Value) -> Ordering {
    let time = |v: &Value| {
        v["created_at"]
            .as_str()
            .and_then(aicos_stop_reports::report_timestamp_millis)
    };
    let by_time = time(a)
        .zip(time(b))
        .map_or(Ordering::Equal, |(a, b)| b.cmp(&a));
    by_time.then_with(|| {
        b["id"]
            .as_f64()
            .zip(a["id"].as_f64())
            .and_then(|(b, a)| b.partial_cmp(&a))
            .unwrap_or(Ordering::Equal)
    })
}
pub(super) enum Reader<'a> {
    Human(&'a HeaderMap),
    Service(&'a str),
}

impl Reader<'_> {
    async fn scope(&self, app: &App) -> Result<TenantScope, Problem> {
        match self {
            Self::Human(headers) => scope(app, headers, None, "catalog.write").await,
            Self::Service(tenant) => service_scope(app.db.begin().await?, (*tenant).into()).await,
        }
    }
}

pub(super) async fn refresh(
    app: &App,
    id: &RequestId,
    reader: Reader<'_>,
    key: &str,
) -> Result<Value, Problem> {
    let mut ctx = reader.scope(app).await?;
    let key = uuid_param("deploymentId", key)?;
    let initial = deploy::detail(&mut ctx.tx, &key).await?;
    let external = initial["externalId"]
        .as_str()
        .filter(|s| !s.is_empty() && initial["provider"] == "github")
        .ok_or(Problem::ResourceConflict(
            "This deployment is not recorded on GitHub; its outcome is reported, not read.",
        ))?;
    let status = initial["status"].as_str().ok_or(Problem::Internal)?;
    if status != "in_progress" {
        return Err(Problem::LifecycleConflict(format!(
            "This deployment is already {status}."
        )));
    }
    let repo = workflow_runs::Repository::load(
        app,
        &mut ctx,
        initial["repositoryId"].as_str().ok_or(Problem::Internal)?,
    )
    .await?;
    ctx.tx.commit().await?;
    let list = async {
        let root = github::repository_url(&repo.owner, &repo.name)?;
        if external.len() > 20 || !external.bytes().all(|b| b.is_ascii_digit()) {
            return Err(ReadError::Http(
                reqwest::StatusCode::BAD_REQUEST,
                "invalid deployment id".into(),
                false,
            ));
        }
        let url = root
            .join(&format!("deployments/{external}/statuses?per_page=30"))
            .map_err(|_| ReadError::Json)?;
        repo.read(app, url).await
    }
    .await
    .map_err(|e| {
        if matches!(e, ReadError::Json) {
            Problem::Internal
        } else if e.transient() {
            Problem::NotReadyDetail("GitHub is unavailable right now. Try again shortly.".into())
        } else {
            Problem::LifecycleConflict(repo.clean(
                format!(
                    "GitHub refused to list deployment statuses: {}",
                    e.message()
                ),
                500,
            ))
        }
    })?;
    let mut statuses = list
        .as_array()
        .ok_or(Problem::Internal)?
        .iter()
        .collect::<Vec<_>>();
    statuses.sort_by(|a, b| newest(a, b));
    let mut ctx = reader.scope(app).await?;
    deploy::lock(&mut ctx.tx, &key).await?;
    let mut current = deploy::detail(&mut ctx.tx, &key).await?;
    if current["status"] == "in_progress"
        && let Some(latest) = statuses.first()
    {
        let state = latest["state"].as_str().ok_or(Problem::Internal)?;
        let description = latest["description"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|s| format!(": {s}"))
            .unwrap_or_default();
        let detail = workflow_runs::clip(&format!("GitHub reports {state}{description}"), 2000);
        let outcome = match state {
            "success" => Some("succeeded"),
            "failure" | "error" => Some("failed"),
            _ => None,
        };
        if let Some(outcome) = outcome {
            sqlx::query("SELECT set_config('app.deployment_outcome','github',true)")
                .execute(&mut *ctx.tx)
                .await?;
            current = outcome::complete(
                &mut ctx,
                id,
                &key,
                None,
                outcome::Completion {
                    outcome,
                    detail: &detail,
                    environment_url: safe_url(&latest["environment_url"]).as_deref(),
                    log_url: safe_url(&latest["log_url"]).as_deref(),
                    source: "github",
                },
            )
            .await?;
        } else if current["statusDetail"] != detail {
            sqlx::query("UPDATE deployments SET status_detail=$2 WHERE id=$1::text::uuid")
                .bind(&key)
                .bind(detail)
                .execute(&mut *ctx.tx)
                .await?;
            current = deploy::detail(&mut ctx.tx, &key).await?;
        }
    }
    ctx.tx.commit().await?;
    Ok(current)
}
