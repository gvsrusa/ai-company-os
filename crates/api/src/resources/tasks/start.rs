mod authorized;
pub(in crate::resources) use authorized::{Ready, mark_ready, released, settle};
mod baseline;
pub(in crate::resources) use baseline::ProviderHead;
mod record;
use super::*;
use crate::resources::change::Change;

fn term(code: &'static str, why: impl Into<String>) -> Problem {
    Problem::RunTerm {
        code,
        detail: why.into(),
        renewal_field: None,
    }
}

pub(super) async fn direct(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    req: Request,
) -> Response {
    handle(&app, &id, &task, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn handle(app: &App, id: &RequestId, task: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let task = uuid_param("taskId", task)?;
    let data = intent::run_start(&req)?;
    let head = if let Some(check) = data["baselineCheckId"].as_str() {
        let provider = baseline::ProviderHead::load(app, &mut ctx, check).await?;
        ctx.tx.commit().await?;
        let observed = match provider {
            Some(p) => p.read(app).await,
            None => None,
        };
        ctx.tx = Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: &task,
            kind: "task",
            version: 1,
        }
        .transaction(&app.db)
        .await?;
        observed
    } else {
        None
    };
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    let key = app.work_key.as_deref().ok_or_else(|| {
        Problem::NotReadyDetail(
            "The worker envelope signing key is not configured on this deployment.".into(),
        )
    })?;
    let (status, dto) = if let Some(stored) = idem.replay(&mut ctx.tx).await? {
        stored
    } else {
        let dto = create(app, &mut ctx, id, &task, &data, head.as_deref(), None).await?;
        // ADR-0222 §6: the person's authorized start succeeded; remember the model it applied (its
        // first route) for this employee and destination. Permission and reasoning are not applied
        // by a run start, so they are left as they were. A replay or a refusal records nothing.
        let (company, project, agent, model): (String, String, String, Option<String>) =
            sqlx::query_as(
                "SELECT company_id::text,project_id::text,agent_id::text,model_routes[1]
                   FROM agent_runs WHERE id=$1::text::uuid",
            )
            .bind(dto["id"].as_str().ok_or(Problem::Internal)?)
            .fetch_one(&mut *ctx.tx)
            .await?;
        crate::resources::assistant_settings::record_use(
            &mut ctx.tx,
            &ctx.tenant,
            &company,
            &ctx.user,
            &agent,
            Some(&project),
            model.as_deref(),
            None,
            None,
        )
        .await?;
        idem.store_status(&mut ctx.tx, StatusCode::ACCEPTED, &dto)
            .await?;
        (StatusCode::ACCEPTED, dto)
    };
    ctx.tx.commit().await?;
    let run = dto["id"].as_str().ok_or(Problem::Internal)?;
    let correlation = RequestId(
        dto["correlationId"]
            .as_str()
            .map_or_else(|| uuid::Uuid::new_v4().to_string(), str::to_owned),
    );
    dispatch::Dispatcher {
        db: &app.db,
        execution: &app.execution,
        signing_key: key.as_bytes(),
    }
    .deliver(
        &Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &correlation,
            key: run,
            kind: "agent_run",
            version: 1,
        },
        None,
    )
    .await?;
    Ok((status, Entity(dto)).into_response())
}

/// ADR-0208: the one follow-up implementing run a mandate starts after its reviews found issues.
pub(in crate::resources) async fn start_followup(
    app: &App,
    ctx: &mut TenantScope,
    id: &RequestId,
    task: &str,
    agent: &str,
    mandate: &str,
) -> Result<Value, Problem> {
    let data = json!({"agentId": agent, "mandateId": mandate, "mandateFollowUp": true});
    create(app, ctx, id, task, &data, None, None).await
}

pub(in crate::resources) async fn start_plan_task(
    app: &App,
    ctx: &mut TenantScope,
    id: &RequestId,
    task: &str,
    item: &Value,
    head: Option<&str>,
) -> Result<Value, Problem> {
    create(app, ctx, id, task, item, head, None).await
}

async fn create(
    app: &App,
    ctx: &mut TenantScope,
    id: &RequestId,
    task: &str,
    data: &Value,
    head: Option<&str>,
    authorization: Option<&authorized::Authorization<'_>>,
) -> Result<Value, Problem> {
    let t = readiness::task_row(&mut ctx.tx, task, true).await?;
    let repo = t.try_get::<Option<&str>, _>("repository_id")?;
    if data
        .get("expectedRepositoryId")
        .is_some_and(|r| r.as_str() != repo)
    {
        return Err(Problem::PreconditionFailed(
            "The task’s repository changed since it was checked. Review the task and its repository, then start again.",
            None,
        ));
    }
    let company: &str = t.try_get("company_id")?;
    crate::resources::company_admission::require_open(&mut ctx.tx, company).await?;
    let agent = data["agentId"].as_str().ok_or(Problem::Internal)?;
    let a = readiness::employee(&mut ctx.tx, company, agent, true)
        .await?
        .ok_or(Problem::MissingDetail(
            "The agent was not found in this company.",
        ))?;
    let assessment = readiness::assess(ctx, task, &t, agent, &a, app.pools.enabled).await?;
    if let Some(p) = assessment.start_refusal {
        return Err(p);
    }
    // ADR-0207: a service-owned employee's runs are attributed to its accountable owner, who must
    // still be an active member for any new run to start.
    let service_owner: Option<String> = a.try_get("service_owner_id")?;
    if let Some(owner) = &service_owner {
        let active: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM memberships WHERE user_id=$1::text::uuid AND state='active' AND role<>'service')")
            .bind(owner).fetch_one(&mut *ctx.tx).await?;
        if !active {
            return Err(term(
                "service_owner_inactive",
                "The accountable owner of this service-owned AI employee is no longer an active member. Assign another owner first.",
            ));
        }
    }
    let mut capped = assessment.preview.clone();
    if let Some(mandate) = data["mandateId"].as_str() {
        let cap = crate::resources::run_mandates::for_start(
            &mut ctx.tx,
            mandate,
            task,
            agent,
            data["mandateFollowUp"] == true,
        )
        .await?;
        let policy = capped["limits"]["maxCostMicros"]
            .as_i64()
            .unwrap_or(i64::MAX);
        capped["limits"]["maxCostMicros"] = json!(policy.min(cap));
    }
    // ADR-0246: a comparison attempt runs within its own reservation; no other start reaches an
    // attempt's task.
    if let Some(cap) = data["comparisonCapMicros"].as_i64() {
        let policy = capped["limits"]["maxCostMicros"]
            .as_i64()
            .unwrap_or(i64::MAX);
        capped["limits"]["maxCostMicros"] = json!(policy.min(cap));
    } else {
        crate::resources::comparison_groups::refuse_child_start(&mut ctx.tx, task).await?;
    }
    let preview = &capped;
    let tools: Vec<String> =
        serde_json::from_value(preview["effectiveTools"].clone()).map_err(|_| Problem::Internal)?;
    let workspace = repo.is_some() && tools.iter().any(|t| readiness::workspace_tool(t));
    let coding = repo.is_some() && tools.iter().any(|t| t == "workspace_write");
    if data["testRepair"] == true && !workspace {
        return Err(term(
            "test_repair_unavailable",
            "A repair of failing tests needs a task with a repository and an AI employee with workspace tools.",
        ));
    }
    if data["publishOnlyIfGreen"] == true && !workspace {
        return Err(term(
            "publish_gate_unavailable",
            "Publishing only if the final tests pass needs a task with a repository and an AI employee with workspace tools.",
        ));
    }
    if data["repositoryChangeRequired"] == true && !coding {
        return Err(term(
            "repository_change_unavailable",
            "Requiring a repository change needs a task with a repository and an AI employee that may write workspace files.",
        ));
    }
    let feedback:Option<(String,bool)>=sqlx::query_as("SELECT tr.id::text,rc.transition_id IS NOT NULL FROM task_transitions tr LEFT JOIN rework_continuations rc ON rc.transition_id=tr.id
        WHERE tr.task_id=$1::text::uuid AND tr.from_state='in_review' AND tr.to_state='ready' ORDER BY tr.created_at DESC,tr.id DESC LIMIT 1").bind(task).fetch_optional(&mut *ctx.tx).await?;
    let baseline = if let Some(check) = data["baselineCheckId"].as_str() {
        Some(
            baseline::validate(
                &mut ctx.tx,
                &t,
                &a,
                check,
                head,
                feedback.as_ref().is_some_and(|r| r.1),
            )
            .await?,
        )
    } else {
        None
    };
    sqlx::query("SELECT r.id FROM requirements r WHERE r.company_id=$1::text::uuid AND EXISTS
        (SELECT 1 FROM requirement_links l WHERE l.requirement_id=r.id AND l.subject_type='task' AND l.subject_id=$2::text::uuid) FOR SHARE OF r")
        .bind(company).bind(task).fetch_all(&mut *ctx.tx).await?;
    let pool: Option<&str> = a.try_get("worker_pool_id")?;
    let files = if let Some(pin) = data.get("startFrom") {
        if baseline.is_some() {
            return Err(term(
                "file_start_unavailable",
                "A run starts from a tested baseline or from an attempt’s files, not both.",
            ));
        }
        let run = pin["runId"].as_str().ok_or(Problem::Internal)?;
        match file_starts::choice(&mut ctx.tx, task, run, coding, pool.is_some()).await? {
            file_starts::Choice::Missing => return Err(Problem::Missing),
            file_starts::Choice::Refused(m) => return Err(term("file_start_unavailable", m)),
            file_starts::Choice::Eligible(s)
                if pin["terminalSeq"].as_f64() != Some(f64::from(s.terminal_seq))
                    || pin["manifestDigest"] != s.digest =>
            {
                return Err(Problem::PreconditionFailed(
                    "The attempt’s files are not the ones shown. Open the start again to see them as recorded.",
                    None,
                ));
            }
            file_starts::Choice::Eligible(s) => Some((run, s)),
        }
    } else {
        None
    };
    let routes: Vec<String> = if preview["routing"] == "ordered" {
        a.try_get("model_routes")?
    } else {
        serde_json::from_value(preview["modelRoutes"].clone()).map_err(|_| Problem::Internal)?
    };
    let key = uuid::Uuid::new_v4().to_string();
    let c = Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "agent_run",
        version: 1,
    };
    record::Run {
        authorization,
        task,
        agent,
        name: a.try_get("name")?,
        company,
        project: t.try_get("project_id")?,
        repo,
        pool,
        preview,
        tools: &tools,
        routes: &routes,
        data,
        feedback: feedback.as_ref().map(|f| f.0.as_str()),
        baseline: baseline.as_deref(),
        files: files.as_ref(),
        service_owner: service_owner.as_deref(),
    }
    .save(&mut ctx.tx, &c)
    .await?;
    run_view(&mut ctx.tx, &key).await
}
