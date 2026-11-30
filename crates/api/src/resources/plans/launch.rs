mod fields;
mod submit;
use super::*;
use crate::resources::change::Change;
use axum::extract::Request;
pub(super) use submit::launch;

pub(super) async fn view(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let key = uuid_param("draftId", &key)?;
        let body: String = sqlx::query_scalar(include_str!("launch/view.sql"))
            .bind(key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        let dto = serde_json::from_str(&body).map_err(|_| Problem::Internal)?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    row_preview(&app, &headers, &key, raw.as_deref().unwrap_or_default())
        .await
        .map(|v| Entity(v).into_response())
        .unwrap_or_else(|e| e.response(&id))
}

async fn row_preview(
    app: &App,
    headers: &HeaderMap,
    key: &str,
    raw: &str,
) -> Result<Value, Problem> {
    let mut ctx = scope(app, headers, None, "company.read").await?;
    let draft = uuid_param("draftId", key)?;
    let fields = query::fields(raw);
    let mut errors = vec![];
    let task = query::uuid(&fields, "taskId", &mut errors);
    let agent = query::uuid(&fields, "agentId", &mut errors);
    let proposed = fields
        .contains_key("repositoryId")
        .then(|| query::uuid(&fields, "repositoryId", &mut errors))
        .flatten();
    input::check_keys(&fields, &["taskId", "agentId", "repositoryId"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let task = task.ok_or(Problem::Internal)?;
    let agent = agent.ok_or(Problem::Internal)?;
    sqlx::query("SELECT 1 FROM plan_drafts WHERE id=$1::text::uuid")
        .bind(&draft)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    sqlx::query(
        "SELECT 1 FROM plan_draft_tasks WHERE draft_id=$1::text::uuid AND created_task_id::text=$2",
    )
    .bind(&draft)
    .bind(task)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::MissingFields(
        "The task was not created by this plan.",
        json!([issue("taskId", "not a task of this plan")]),
    ))?;
    let t = readiness::task_row(&mut ctx.tx, task, false).await?;
    let attached: Option<&str> = t.try_get("repository_id")?;
    let current = proposed.or(attached);
    let mut block = Value::Null;
    if let Some(repo) = proposed.filter(|r| Some(*r) != attached) {
        let (ran,belongs):(bool,bool)=sqlx::query_as("SELECT EXISTS(SELECT 1 FROM agent_runs WHERE task_id=$1::text::uuid),
            EXISTS(SELECT 1 FROM repositories r JOIN applications a ON a.id=r.application_id WHERE r.id=$2::text::uuid AND a.owning_project_id=$3::text::uuid)")
            .bind(task).bind(repo).bind(t.try_get::<&str,_>("project_id")?).fetch_one(&mut *ctx.tx).await?;
        if ran {
            block = json!({"code":"conflict","message":"This task has already run, so its repository is fixed; keep the attached one."});
        } else if !belongs {
            block = json!({"code":"not_found","message":"The repository was not found in this task’s project."});
        }
    }
    let repository = current.filter(|_| block.is_null());
    let label: Option<String> = sqlx::query_scalar(
        "SELECT owner_name||'/'||repo_name FROM repositories WHERE id=$1::text::uuid",
    )
    .bind(repository)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let wait = readiness::open_dependency(&mut ctx.tx, task).await?;
    let employee = readiness::employee(&mut ctx.tx, t.try_get("company_id")?, agent, false)
        .await?
        .ok_or(Problem::MissingDetail(
            "The agent was not found in this company.",
        ))?;
    let run = readiness::assess(&mut ctx, task, &t, agent, &employee, app.pools.enabled)
        .await?
        .preview;
    let state: &str = t.try_get("state")?;
    if block.is_null() {
        if let Some(r) = run["reasons"]
            .as_array()
            .ok_or(Problem::Internal)?
            .iter()
            .find(|v| {
                v["blocking"] == true
                    && v["code"] != "task_not_ready"
                    && v["code"] != "dependency_open"
            })
        {
            block = json!({"code":r["code"],"message":r["message"]});
        } else if !matches!(state, "proposed" | "ready") {
            block = json!({"code":"task_not_ready","message":format!("The task is {}; only a proposed or ready task can be launched.",state.replacen('_'," ",1))});
        }
    }
    let mut tested = Value::Null;
    let mut note = None;
    let waits = wait.is_some();
    if let Some(w) = wait {
        note = Some(format!(
            "It waits for \"{}\", so it starts later; a tested revision pins an immediate start only.",
            w.try_get::<&str, _>("title")?
        ));
        ctx.tx.commit().await?;
    } else if repository.is_some() && block.is_null() && aicos_authz::can(&ctx.role, "run.start") {
        match baselines::view(app, ctx, task, agent, repository).await {
            Ok((view, _)) => (tested, note) = tested_revision(&view)?,
            Err(Problem::Internal) => return Err(Problem::Internal),
            Err(e) => note = Some(e.description().2.to_owned()),
        }
    } else {
        ctx.tx.commit().await?;
    }
    let pool = &run["workerPool"];
    Ok(
        json!({"draftId":draft,"taskId":task,"taskVersion":t.try_get::<i32,_>("version")?,"agentId":agent,"repositoryId":repository,"repositoryName":label,
        "execution":if pool.is_null(){"platform"}else{"pool"},"workerPoolId":pool["id"],"workerPoolName":pool["name"],"waits":waits,"blocking":block,"tested":tested,"testedNote":note}),
    )
}

fn tested_revision(v: &Value) -> Result<(Value, Option<String>), Problem> {
    let c = &v["latest"];
    let passed = c["report"]["passed"] == true;
    if c["status"] == "completed"
        && passed
        && v["current"] == true
        && v["unavailable"].is_null()
        && v["canRequest"] == true
    {
        return Ok((
            json!({"checkId":c["id"],"repositoryName":c["repositoryName"],"defaultBranch":c["defaultBranch"],"commitSha":c["commitSha"],
            "runner":c["profile"]["runner"],"profileVersion":c["profile"]["version"]}),
            None,
        ));
    }
    let repo = v["repositoryName"].as_str().ok_or(Problem::Internal)?;
    let note = if let Some(reason) = v["unavailable"].as_str() {
        reason.to_owned()
    } else if c.is_null() {
        format!("No baseline check of {repo} has run on this employee’s environment.")
    } else if c["status"] != "completed" {
        format!("The latest baseline check of {repo} on this environment has not completed.")
    } else if !passed {
        format!("The latest baseline check of {repo} on this environment did not pass.")
    } else if v["stale"]
        .as_array()
        .is_some_and(|s| s.iter().any(|v| v == "head_moved"))
    {
        format!(
            "{} moved since the passing check of {}.",
            c["defaultBranch"].as_str().ok_or(Problem::Internal)?,
            c["commitSha"]
                .as_str()
                .and_then(|s| s.get(..12))
                .ok_or(Problem::Internal)?
        )
    } else if v["freshness"] == "unverified" {
        "GitHub did not report the branch head right now, so the passing check could not be confirmed current.".to_owned()
    } else {
        "The passing check is out of date (the test profile or runner changed).".to_owned()
    };
    Ok((Value::Null, Some(note)))
}
