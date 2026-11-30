//! Evaluate the permissions, routing, spend and workspace an employee would receive on a task.
mod pool;
mod repository;
pub(super) mod routes;
mod work;
use super::*;
use axum::{Router, routing::get};
use std::collections::BTreeSet;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/projects/{project_id}/coding-setup",
            get(work::setup::handle),
        )
        .route(
            "/v1/tenants/{tenant_id}/first-deliverable",
            get(work::setup::home::handle),
        )
        .route(
            "/v1/projects/{project_id}/runnable-work",
            get(work::runnable),
        )
        .route(
            "/v1/projects/{project_id}/next-task",
            get(work::next::get).put(work::next::put),
        )
        .route(
            "/v1/companies/{company_id}/runnable-blockers",
            get(work::blockers::handle),
        )
        .route("/v1/tasks/{task_id}/run-preview", get(preview))
}
fn reason(code: &str, blocking: bool, message: String) -> Value {
    json!({"code":code,"blocking":blocking,"message":message})
}
fn parameters(raw: &str) -> Result<(String, Option<String>), Problem> {
    let fields = query::fields(raw);
    let mut errors = vec![];
    let agent = query::uuid(&fields, "agentId", &mut errors).map(str::to_owned);
    let run = fields
        .contains_key("fromRunId")
        .then(|| query::uuid(&fields, "fromRunId", &mut errors).map(str::to_owned))
        .flatten();
    input::check_keys(&fields, &["agentId", "fromRunId"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok((agent.ok_or(Problem::Internal)?, run))
}
pub(super) fn workspace_tool(name: &str) -> bool {
    matches!(
        name,
        "workspace_list" | "workspace_read" | "workspace_write" | "run_tests"
    )
}
async fn effective(
    tx: &mut Tx,
    company: &str,
    agent: &[String],
    policy: &[String],
    repo: Option<&str>,
    brief: bool,
    reasons: &mut Vec<Value>,
) -> Result<Vec<String>, Problem> {
    let integrations = runtime_config::grants::active_tools(tx, company).await?;
    let missing = |t: &str| {
        (repo.is_none() && (workspace_tool(t) || t == "request_pull_request_merge"))
            || (!brief && t == "submit_design_concept")
    };
    let mut tools = BTreeSet::new();
    let mut denied = vec![];
    let mut absent = vec![];
    for name in agent {
        if !policy.contains(name) {
            denied.push(name.as_str());
        } else if missing(name) {
            absent.push(name.as_str());
        } else if blueprints::BUILTIN.contains(&name.as_str()) || integrations.contains(name) {
            tools.insert(name.clone());
        }
    }
    if !denied.is_empty() {
        let pronoun = if denied.len() == 1 { "it" } else { "them" };
        reasons.push(reason(
            "policy_denies_tool",
            false,
            format!(
                "The execution policy does not allow {}; the run will not have {pronoun}.",
                denied.join(", ")
            ),
        ));
    }
    if !absent.is_empty() {
        let (verb, pronoun) = if absent.len() == 1 {
            ("needs", "it")
        } else {
            ("need", "them")
        };
        reasons.push(reason("tool_needs_context",false,format!("{} {verb} a repository or design brief this task does not have; the run will not have {pronoun}.",absent.join(", "))));
    }
    if let Some(repo) = repo
        && tools.iter().any(|t| workspace_tool(t))
        && let Some(r) = repository::blocker(tx, repo).await?
    {
        reasons.push(r);
    }
    Ok(tools.into_iter().collect())
}
async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &task, query.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn read(app: &App, headers: &HeaderMap, task: &str, raw: &str) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "run.read").await?;
    let (agent, from) = parameters(raw)?;
    let task = uuid_param("taskId", task)?;
    let t = task_row(&mut ctx.tx, &task, false).await?;
    let a = employee(&mut ctx.tx, t.try_get("company_id")?, &agent, false)
        .await?
        .ok_or(Problem::MissingDetail(
            "The agent was not found in this company.",
        ))?;
    let mut dto = assess(&mut ctx, &task, &t, &agent, &a, app.pools.enabled)
        .await?
        .preview;
    if let Some(from) = from {
        let coding = t.try_get::<Option<&str>, _>("repository_id")?.is_some()
            && dto["effectiveTools"]
                .as_array()
                .ok_or(Problem::Internal)?
                .iter()
                .any(|t| t == "workspace_write");
        if let Some(message) = file_starts::choice(
            &mut ctx.tx,
            &task,
            &from,
            coding,
            !dto["workerPool"].is_null(),
        )
        .await?
        .preview_problem()
        {
            dto["reasons"]
                .as_array_mut()
                .ok_or(Problem::Internal)?
                .push(reason("file_start_refused", true, message));
            dto["ready"] = json!(false);
        }
    }
    ctx.tx.commit().await?;
    let workers = app.execution.ledger_worker_state().await;
    if let Some(message) = workers.message() {
        dto["reasons"]
            .as_array_mut()
            .ok_or(Problem::Internal)?
            .push(reason(
                if workers.name() == "offline" {
                    "ledger_worker_offline"
                } else {
                    "ledger_worker_unknown"
                },
                false,
                message.to_owned(),
            ));
    }
    Ok(Entity(dto).into_response())
}

pub(super) async fn task_row(tx: &mut Tx, task: &str, lock: bool) -> Result<PgRow, Problem> {
    let sql = if lock {
        concat!(include_str!("readiness/task.sql"), " FOR UPDATE")
    } else {
        include_str!("readiness/task.sql")
    };
    sqlx::query(sql)
        .bind(task)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)
}

pub(super) async fn employee(
    tx: &mut Tx,
    company: &str,
    agent: &str,
    lock: bool,
) -> Result<Option<PgRow>, Problem> {
    let sql = if lock {
        concat!(include_str!("readiness/employee.sql"), " FOR SHARE")
    } else {
        include_str!("readiness/employee.sql")
    };
    Ok(sqlx::query(sql)
        .bind(agent)
        .bind(company)
        .fetch_optional(&mut **tx)
        .await?)
}

pub(super) struct Assessment {
    pub(super) preview: Value,
    pub(super) start_refusal: Option<Problem>,
}

pub(super) async fn assess(
    ctx: &mut TenantScope,
    task: &str,
    t: &PgRow,
    agent: &str,
    a: &PgRow,
    pools_enabled: bool,
) -> Result<Assessment, Problem> {
    let company: &str = t.try_get("company_id")?;
    let name: &str = a.try_get("name")?;
    let mut reasons = vec![];
    match a.try_get::<&str, _>("status")? {
        "paused" => reasons.push(reason(
            "agent_paused",
            true,
            format!("{name} is paused. Resume them on the AI employees page to give them runs."),
        )),
        "active" => {}
        _ => reasons.push(reason(
            "agent_retired",
            true,
            format!("{name} is retired and can never run again."),
        )),
    }
    let state: &str = t.try_get("state")?;
    if state != "ready" {
        reasons.push(reason(
            "task_not_ready",
            true,
            format!(
                "Only a ready task can be run; this one is {}.",
                state.replacen('_', " ", 1)
            ),
        ));
    }
    let dependency = open_dependency(&mut ctx.tx, task).await?;
    if let Some(dep) = &dependency {
        reasons.push(reason(
            "dependency_open",
            true,
            format!(
                "It waits for \"{}\", which is {} and not accepted yet.",
                dep.try_get::<&str, _>("title")?,
                dep.try_get::<&str, _>("state")?.replacen('_', " ", 1)
            ),
        ));
    }
    let pool_id: Option<&str> = a.try_get("worker_pool_id")?;
    let pool = pool::assess(ctx, company, pool_id, name, pools_enabled, &mut reasons).await?;
    let policy = runtime_config::policy(&mut ctx.tx, company).await?;
    let strings = |key: &str| {
        serde_json::from_value::<Vec<String>>(policy[key].clone()).map_err(|_| Problem::Internal)
    };
    let configured: Vec<String> = a.try_get("model_routes")?;
    let routing = policy["routing"].as_str().ok_or(Problem::Internal)?;
    let routes = routes::models(
        &mut ctx.tx,
        company,
        &configured,
        &strings("allowedModelRoutes")?,
        routing,
    )
    .await?;
    if routes.is_empty() {
        let verb = if routing == "ordered" {
            "(the preferred one) is"
        } else {
            "are"
        };
        reasons.push(reason("no_model_route",true,format!("None of {name}'s models can be used: {} {verb} not allowed by the execution policy.",configured.join(", "))));
    }
    routes::spend(
        &mut ctx.tx,
        routes::Cost {
            company,
            project: t.try_get("project_id")?,
            agent: name,
            private: pool_id.is_some(),
            budget: policy["maxCostMicros"].as_i64().ok_or(Problem::Internal)?,
        },
        &routes,
        &mut reasons,
    )
    .await?;
    let repo: Option<&str> = t.try_get("repository_id")?;
    let tools = effective(
        &mut ctx.tx,
        company,
        &a.try_get::<Vec<String>, _>("allowed_tools")?,
        &strings("allowedTools")?,
        repo,
        t.try_get("brief")?,
        &mut reasons,
    )
    .await?;
    let ready = !reasons.iter().any(|r| r["blocking"] == true);
    let mut start_refusal = None;
    for r in reasons.iter().filter(|r| r["blocking"] == true) {
        let message = r["message"].as_str().ok_or(Problem::Internal)?;
        let code = match r["code"].as_str() {
            Some("pool_offline") => continue, // Dispatch confirms liveness after the run is recorded.
            Some("agent_paused" | "agent_retired") => {
                start_refusal = Some(Problem::LifecycleConflict(format!(
                    "Agent {name} is {}.",
                    a.try_get::<&str, _>("status")?
                )));
                break;
            }
            Some("task_not_ready") => {
                start_refusal = Some(Problem::LifecycleConflict(format!(
                    "Only a ready task can be run (this one is {state})."
                )));
                break;
            }
            Some("dependency_open") => {
                let d = dependency.as_ref().ok_or(Problem::Internal)?;
                start_refusal = Some(Problem::LifecycleConflict(format!(
                    "This task cannot become running: it depends on \"{}\" ({}), which is {} and not accepted yet.",
                    d.try_get::<&str, _>("title")?,
                    d.try_get::<&str, _>("id")?,
                    d.try_get::<&str, _>("state")?
                )));
                break;
            }
            Some("pool_revoked" | "pools_disabled") => {
                start_refusal =
                    runtime_config::pool_status(pools_enabled, pool["status"].as_str()).err();
                break;
            }
            Some("no_model_route") => {
                start_refusal = Some(Problem::LifecycleConflict(if routing == "ordered" {
                    format!(
                        "Model route {} is not allowed by the company execution policy.",
                        configured.first().map(String::as_str).unwrap_or("")
                    )
                } else {
                    format!(
                        "None of the agent's model routes ({}) is allowed by the company execution policy.",
                        configured.join(", ")
                    )
                }));
                break;
            }
            Some("pool_worker_outdated") => "pool_worker_outdated",
            Some("pool_paid_route_capped" | "pool_paid_route_unbounded") => "model_cost_unbounded",
            Some("spend_limit_exhausted") => "project_spend_limit_exceeded",
            _ if r.get("repository").is_some() => "repository_not_codable",
            _ => return Err(Problem::Internal),
        };
        start_refusal = Some(Problem::RunTerm {
            code,
            detail: message.to_owned(),
            renewal_field: None,
        });
        break;
    }
    Ok(Assessment {
        start_refusal,
        preview: json!({"taskId":task,"agentId":agent,"agentVersion":a.try_get::<i32,_>("version")?,
        "ready":ready,"routing":routing,"modelRoutes":routes,"effectiveTools":tools,"workerPool":pool,
        "limits":{"maxSteps":policy["maxSteps"],"maxToolCalls":policy["maxToolCalls"],"maxTotalTokens":policy["maxTotalTokens"],
            "maxDurationSeconds":policy["maxDurationSeconds"],"maxCostMicros":policy["maxCostMicros"]},"policyVersion":policy["version"],"reasons":reasons}),
    })
}

pub(super) async fn open_dependency(tx: &mut Tx, task: &str) -> Result<Option<PgRow>, Problem> {
    Ok(sqlx::query("SELECT t.id::text,t.title,t.state FROM task_dependencies d JOIN tasks t ON t.id=d.depends_on_task_id
        WHERE d.task_id=$1::text::uuid AND t.state NOT IN ('accepted','cancelled') AND NOT EXISTS(SELECT 1 FROM capability_request_links l
        JOIN capability_requests c ON c.id=l.request_id WHERE l.blocked_task_id=d.task_id AND c.provider_task_id=t.id AND c.state IN ('published','consumer_integration','verified_closed'))
        ORDER BY d.created_at,d.depends_on_task_id LIMIT 1").bind(task).fetch_optional(&mut **tx).await?)
}
