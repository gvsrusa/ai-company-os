use crate::resources::*;
use crate::tenants::{issue, type_name};
use serde_json::Map;

pub(super) const OFFLINE: &str =
    "The AI employee’s private worker pool has not been seen recently; start it and try again.";
pub(super) fn conflict(code: &'static str, detail: impl Into<String>) -> Problem {
    Problem::RunTerm {
        code,
        detail: detail.into(),
        renewal_field: None,
    }
}

pub(super) fn agent_id(obj: &Map<String, Value>) -> Result<String, Problem> {
    let value = obj.get("agentId");
    let mut issues = vec![];
    let id = match value.and_then(Value::as_str) {
        Some(s) if valid_dto_uuid(s) => Some(s.to_owned()),
        Some(_) => {
            issues.push(issue("agentId", "Invalid UUID"));
            None
        }
        None => {
            issues.push(issue(
                "agentId",
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(value)
                ),
            ));
            None
        }
    };
    input::check_keys(obj, &["agentId"], &mut issues);
    if !issues.is_empty() {
        return Err(input::invalid(issues));
    }
    id.ok_or(Problem::Internal)
}
pub(super) struct Selection {
    pub(super) task: String,
    pub(super) company: String,
    pub(super) project: String,
    pub(super) agent: String,
    pub(super) repo: String,
    pub(super) pool: Option<String>,
    pool_name: Option<String>,
    pub(super) offline: bool,
    pub(super) connection: Option<String>,
    credential: Option<String>,
    local: bool,
    pub(super) owner: String,
    pub(super) name: String,
    pub(super) profile: Value,
    pub(super) reason: Option<String>,
}
impl Selection {
    pub(super) fn label(&self) -> String {
        format!("{}/{}", self.owner, self.name)
    }
    pub(super) fn execution(&self) -> &'static str {
        if self.pool.is_some() {
            "pool"
        } else {
            "platform"
        }
    }
    pub(super) async fn load(
        ctx: &mut TenantScope,
        task: &str,
        agent: &str,
        repository: Option<&str>,
        pools: bool,
    ) -> Result<Self, Problem> {
        let row = sqlx::query(include_str!("selection.sql"))
            .bind(task)
            .bind(agent)
            .bind(repository)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        let agent = row.try_get::<Option<String>, _>("agent")?.ok_or_else(|| {
            Problem::MissingFields(
                "The AI employee was not found in this company.",
                json!([issue("agentId", "not an AI employee of the task’s company")]),
            )
        })?;
        let repo = row.try_get::<Option<String>, _>("repo")?.ok_or_else(|| {
            conflict(
                "baseline_check_unavailable",
                "The task names no repository, so there is nothing to test.",
            )
        })?;
        let owner: String = row.try_get("owner")?;
        let name: String = row.try_get("name")?;
        let label = format!("{owner}/{name}");
        let state: &str = row.try_get("task_state")?;
        let local = row.try_get::<&str, _>("provider")? != "github";
        let verification: &str = row.try_get("verification_status")?;
        let credential = row
            .try_get::<Option<String>, _>("credential_ref")?
            .filter(|r| {
                !r.is_empty()
                    && row.get::<Option<&str>, _>("connection_provider") == Some("github")
                    && row.get::<Option<&str>, _>("connection_status") == Some("active")
            });
        let pool = row.try_get::<Option<String>, _>("pool_id")?;
        let reason = if matches!(state, "accepted" | "cancelled") {
            Some(format!("The task is {state}; choose an open task."))
        } else if row.try_get::<&str, _>("agent_status")? == "retired" {
            Some("The AI employee is retired.".into())
        } else if local {
            Some(format!(
                "{label} is a local git repository; baseline checks download a GitHub repository into the sandbox."
            ))
        } else if verification != "verified" {
            let state = if verification == "unverified" {
                "not verified"
            } else {
                verification
            };
            Some(format!(
                "{label} is {state} at its provider; verify it first."
            ))
        } else if credential.is_none() {
            Some(format!("{label} has no active GitHub connection."))
        } else if pool.is_some() && !pools {
            Some("Private worker pools are disabled on this deployment, so the AI employee’s pool cannot run the check.".into())
        } else if pool.is_some() && row.try_get::<Option<&str>, _>("pool_status")? != Some("active")
        {
            Some("The AI employee’s private worker pool is revoked.".into())
        } else {
            None
        };
        let p = profiles::view(&mut ctx.tx, &repo).await?;
        let profile = json!({"runner":p["runner"],"version":p["version"],"timeoutSeconds":p["timeoutSeconds"],"command":p["command"],"image":p["image"]});
        Ok(Self {
            task: row.try_get("task")?,
            company: row.try_get("company")?,
            project: row.try_get("project")?,
            agent,
            repo,
            offline: pool.is_some() && !row.try_get::<bool, _>("online")?,
            pool,
            pool_name: row.try_get("pool_name")?,
            connection: row.try_get("connection")?,
            credential,
            local,
            owner,
            name,
            profile,
            reason,
        })
    }
    pub(super) async fn token(
        &self,
        app: &App,
        ctx: &mut TenantScope,
    ) -> Result<Option<zeroize::Zeroizing<String>>, Problem> {
        if self.local {
            return Ok(None);
        }
        if self.credential.is_none() {
            return Err(Problem::ResourceConflict(
                "The repository has no active connection.",
            ));
        }
        secrets::credential(
            app,
            ctx,
            &self.company,
            self.credential.as_deref(),
            "the API",
        )
        .await
    }
    pub(super) async fn info(
        &self,
        app: &App,
        token: Option<zeroize::Zeroizing<String>>,
    ) -> Result<Option<repositories::Info>, Problem> {
        repositories::observe(
            app,
            &self.owner,
            &self.name,
            token.as_ref().map(|t| t.as_str()),
        )
        .await
    }
}

pub(crate) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn read(app: &App, h: &HeaderMap, key: &str, raw: &str) -> Result<Response, Problem> {
    let ctx = scope(app, h, None, "run.read").await?;
    let agent = agent_id(&query::fields(raw))?;
    let task = uuid_param("taskId", key)?;
    let (dto, split_tail) = view(app, ctx, &task, &agent, None).await?;
    if let Some(tail) = split_tail {
        let latest = raw_member(&dto["latest"], "log", &tail)?;
        let wire = raw_member(&dto, "latest", &latest)?;
        Ok(crate::http::JsonBytes(wire.into_bytes()).into_response())
    } else {
        Ok(Entity(dto).into_response())
    }
}

pub(in crate::resources) async fn view(
    app: &App,
    mut ctx: TenantScope,
    task: &str,
    agent: &str,
    repository: Option<&str>,
) -> Result<(Value, Option<String>), Problem> {
    let sel = Selection::load(&mut ctx, task, agent, repository, app.pools.enabled).await?;
    let row = sqlx::query(concat!(include_str!("check.sql"),
        " WHERE repository_id=$1::text::uuid AND worker_pool_id IS NOT DISTINCT FROM $2::text::uuid ORDER BY created_at DESC,id DESC LIMIT 1"))
        .bind(&sel.repo).bind(&sel.pool).fetch_optional(&mut *ctx.tx).await?;
    let (mut latest, overdue) = match row {
        Some(r) => (super::dto(&r)?, r.try_get::<bool, _>("overdue")?),
        None => (Value::Null, false),
    };
    let mut split_tail = None;
    if let Some(log) = latest["log"].as_str() {
        let units = log.encode_utf16().collect::<Vec<_>>();
        if units.len() > 16_000 {
            let tail = &units[units.len() - 16_000..];
            if (0xdc00..=0xdfff).contains(&tail[0]) {
                // A JavaScript slice may begin with the second half of a surrogate pair.
                split_tail = Some(aicos_js_json::quote_units(tail));
                latest["log"] = Value::Null;
            } else {
                latest["log"] = json!(String::from_utf16(tail).map_err(|_| Problem::Internal)?);
            }
            latest["logTruncated"] = json!(true);
        }
    }
    let observe = sel.reason.is_none() || latest["status"] == "completed";
    let token = if observe {
        sel.token(app, &mut ctx).await.ok()
    } else {
        None
    };
    ctx.tx.commit().await?;
    let head = if let Some(token) = token {
        sel.info(app, token).await.ok().flatten().map(|r| r.head)
    } else {
        None
    };
    let mut stale = vec![];
    if !latest.is_null() {
        if latest["profile"]["runner"] != sel.profile["runner"]
            || latest["profile"]["version"] != sel.profile["version"]
        {
            stale.push("profile_changed");
        }
        if latest["profile"]["image"] != sel.profile["image"] {
            stale.push("runner_image_changed");
        }
        if head
            .as_ref()
            .is_some_and(|s| latest["commitSha"] != s.as_str())
        {
            stale.push("head_moved");
        }
    }
    let freshness = (latest["status"] == "completed").then(|| {
        if !stale.is_empty() {
            "stale"
        } else if head.is_some() {
            "current"
        } else {
            "unverified"
        }
    });
    let unavailable = sel
        .reason
        .as_deref()
        .or_else(|| sel.offline.then_some(OFFLINE));
    let dto = json!({"taskId":sel.task,"agentId":sel.agent,"repositoryId":sel.repo,"repositoryName":sel.label(),"execution":sel.execution(),
        "workerPoolId":sel.pool,"workerPoolName":sel.pool_name,"profile":sel.profile,"headSha":head,"unavailable":unavailable,"latest":latest,
        "overdue":overdue,"freshness":freshness,"current":freshness==Some("current"),"stale":stale,"canRequest":aicos_authz::can(&ctx.role,"run.start")});
    Ok((dto, split_tail))
}

// Serialize in the original field order to preserve both the escaped string and the weak ETag.
fn raw_member(object: &Value, field: &str, raw: &str) -> Result<String, Problem> {
    use aicos_js_json::stringify::ordinary;
    let mut entries = Vec::new();
    for (k, v) in object.as_object().ok_or(Problem::Internal)? {
        let value = if k == field {
            raw.to_owned()
        } else {
            ordinary(v)
        };
        entries.push(format!("{}:{value}", ordinary(&json!(k))));
    }
    Ok(format!("{{{}}}", entries.join(",")))
}
