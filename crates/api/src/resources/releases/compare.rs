use super::*;
use crate::resources::repositories::{self, CompareFailure};
use serde::Serialize;

const NOTE: &str = "Pull requests are listed when their recorded head or merge commit is exactly one of the commits the repository provider lists for base..head. Pull requests not tracked by the platform, and commits beyond the listed range, are not covered.";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Side {
    #[serde(skip)]
    application_id: String,
    deployment_id: String,
    environment: String,
    status: String,
    revision: String,
    repository_id: String,
    finished_at: Option<String>,
}

async fn side(
    tx: &mut Tx,
    deployment: Option<&str>,
    live_for: Option<&Side>,
) -> Result<Option<Side>, Problem> {
    let row = sqlx::query(
        "SELECT id::text,application_id::text,environment,status,revision,repository_id::text,
        to_char(finished_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS finished
        FROM deployments WHERE id=$1::text::uuid OR ($1 IS NULL AND application_id=$2::text::uuid
        AND environment=$3 AND status='succeeded' AND id<>$4::text::uuid)
        ORDER BY finished_at DESC NULLS LAST,created_at DESC,id DESC LIMIT 1",
    )
    .bind(deployment)
    .bind(live_for.map(|h| &h.application_id))
    .bind(live_for.map(|h| &h.environment))
    .bind(live_for.map(|h| &h.deployment_id))
    .fetch_optional(&mut **tx)
    .await?;
    row.map(|r| {
        Ok(Side {
            application_id: r.try_get("application_id")?,
            deployment_id: r.try_get("id")?,
            environment: r.try_get("environment")?,
            status: r.try_get("status")?,
            revision: r.try_get("revision")?,
            repository_id: r.try_get("repository_id")?,
            finished_at: r.try_get("finished")?,
        })
    })
    .transpose()
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Coverage {
    divergent_history: bool,
    truncated: bool,
    provider_unavailable: bool,
    no_base: bool,
    different_repositories: bool,
}

struct Comparison {
    head: Side,
    base: Option<Side>,
    explicit: bool,
    coverage: Coverage,
}
impl Comparison {
    fn response(&self, range: &Value, prs: &Value) -> Response {
        Entity(json!({"head":self.head,"base":self.base,"baseSelection":if self.explicit {"explicit"} else {"environment_live"},
            "range":range,"pullRequests":prs,"coverage":self.coverage,"note":NOTE})).into_response()
    }
    fn unknown(&self, reason: impl AsRef<str>) -> Response {
        let unknown = json!({"status":"unknown","reason":reason.as_ref()});
        self.response(&unknown, &unknown)
    }
}

pub(super) async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    headers: HeaderMap,
    Path(key): Path<String>,
    RawQuery(raw): RawQuery,
) -> Response {
    compare(&app, &headers, &key, raw.as_deref().unwrap_or_default())
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn compare(
    app: &App,
    headers: &HeaderMap,
    key: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "catalog.read").await?;
    let key = uuid_param("deploymentId", key)?;
    let fields = query::fields(raw);
    let mut issues = vec![];
    let explicit = fields.contains_key("baseDeploymentId");
    let base_id = explicit
        .then(|| query::uuid(&fields, "baseDeploymentId", &mut issues))
        .flatten();
    input::check_keys(&fields, &["baseDeploymentId"], &mut issues);
    if !issues.is_empty() {
        return Err(input::invalid(issues));
    }
    let head = side(&mut ctx.tx, Some(&key), None)
        .await?
        .ok_or(Problem::Missing)?;
    let base = side(&mut ctx.tx, base_id, Some(&head)).await?;
    let mut result = Comparison {
        head,
        base,
        explicit,
        coverage: Coverage::default(),
    };
    let Some(base) = &result.base else {
        if explicit {
            return Err(Problem::Missing);
        }
        result.coverage.no_base = true;
        return Ok(result.unknown(format!(
            "No succeeded {} deployment of this application is recorded to compare with.",
            result.head.environment
        )));
    };
    if base.application_id != result.head.application_id {
        return Err(Problem::NotComparable);
    }
    if base.repository_id != result.head.repository_id {
        result.coverage.different_repositories = true;
        return Ok(result.unknown("The two deployments were built from different repositories, so no commit range connects them."));
    }
    let repo = sqlx::query("SELECT r.provider,r.owner_name,r.repo_name,c.company_id::text,c.credential_ref
        FROM repositories r LEFT JOIN connections c ON c.id=r.connection_id AND c.provider='github' AND c.status='active'
        WHERE r.id=$1::text::uuid").bind(&result.head.repository_id).fetch_one(&mut *ctx.tx).await?;
    let owner = repo.try_get("owner_name")?;
    let name = repo.try_get("repo_name")?;
    let local = repo.try_get::<&str, _>("provider")? == "local_git";
    let token = if local {
        if app.local_git_root.is_none() {
            result.coverage.provider_unavailable = true;
            return Ok(result.unknown("The repository cannot be read: Local git repositories are disabled on this deployment (ALLOW_LOCAL_GIT_REPOSITORIES, LOCAL_GIT_ROOT)."));
        }
        None
    } else {
        let Some(reference) = repo.try_get::<Option<&str>, _>("credential_ref")? else {
            result.coverage.provider_unavailable = true;
            return Ok(result.unknown(
                "The repository cannot be read: The repository has no active connection.",
            ));
        };
        match secrets::credential(
            app,
            &mut ctx,
            repo.try_get("company_id")?,
            Some(reference),
            "the API",
        )
        .await
        {
            Ok(token) => token,
            Err(p @ (Problem::NotReadyDetail(_) | Problem::LifecycleConflict(_))) => {
                result.coverage.provider_unavailable = true;
                return Ok(result.unknown(format!(
                    "The repository cannot be read: {}",
                    p.description().2
                )));
            }
            Err(p) => return Err(p),
        }
    };
    ctx.tx.commit().await?;
    let range = if local {
        repositories::local::compare(
            app.local_git_root.as_deref().ok_or(Problem::Internal)?,
            owner,
            name,
            &base.revision,
            &result.head.revision,
        )
        .await
    } else {
        repositories::github::compare(
            app.provider_http.as_ref(),
            owner,
            name,
            token.as_ref().ok_or(Problem::Internal)?.as_str(),
            &base.revision,
            &result.head.revision,
        )
        .await
    };
    let range = match range {
        Ok(r) => r,
        Err(e) => {
            let who = if local {
                "The local git repository"
            } else {
                "GitHub"
            };
            let reason = match e {
                CompareFailure::Unavailable => {
                    result.coverage.provider_unavailable = true;
                    format!("{who} is unavailable right now, so the commit range is unknown.")
                }
                CompareFailure::MissingRevision => format!(
                    "{who} does not know one of the two revisions, so the commit range is unknown."
                ),
                CompareFailure::Refused(m) => connections::redact(
                    format!("{who} refused the comparison: {m}"),
                    token.as_ref().map(|v| v.as_str()).unwrap_or(""),
                ),
            };
            return Ok(result.unknown(reason));
        }
    };
    result.coverage.truncated = range.truncated;
    result.coverage.divergent_history = range.behind > 0;
    let mut prs = vec![];
    if !range.commits.is_empty() {
        let mut ctx = scope(app, headers, None, "catalog.read").await?;
        prs = docs(
            sqlx::query_scalar(include_str!("compare_prs.sql"))
                .bind(&result.head.repository_id)
                .bind(&range.commits)
                .fetch_all(&mut *ctx.tx)
                .await?,
        )?;
        ctx.tx.commit().await?;
        for pr in &mut prs {
            for check in pr["checks"].as_array_mut().ok_or(Problem::Internal)? {
                let mut dto = json!({"id":check["id"]});
                for key in ["name", "status", "conclusion", "url"] {
                    if let Some(v) = check.get(key) {
                        dto[key] = v.clone();
                    }
                }
                *check = dto;
            }
        }
    }
    let known = json!({"status":"known","value":{"status":range.status,"aheadBy":range.ahead,"behindBy":range.behind,"mergeBaseSha":range.merge_base,"commits":range.commits}});
    Ok(result.response(&known, &json!({"status":"known","value":prs})))
}
