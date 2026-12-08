use super::*;
use crate::{idempotency::PostKey, request::JsonBody};
use axum::{extract::Request, http::StatusCode};

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    request(&app, &id, &key, req, false)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
pub(super) async fn retry(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    request(&app, &id, &key, req, true)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

fn input_body(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let mut body = json!({"projectId":uuid("projectId",obj.get("projectId"),&mut errors),"agentId":uuid("agentId",obj.get("agentId"),&mut errors)});
    if let Some(v) = obj.get("requirementIds") {
        body["requirementIds"] = list_field("requirementIds", "requirementIds", v, &mut errors);
    }
    // ADR-0217: a Cowork draft carries the founder's prompt and the preview basis reviewed.
    if let Some(v) = obj.get("intent") {
        body["intent"] = basis::intent(v, &mut errors);
    }
    if let Some(v) = obj.get("basis") {
        if obj.contains_key("intent") {
            body["basis"] = basis::input(v, &mut errors);
        } else {
            errors.push(issue(
                "basis",
                "a preview basis is sent only with a Cowork intent",
            ));
        }
    }
    input::check_keys(
        obj,
        &["projectId", "agentId", "requirementIds", "intent", "basis"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    if body.get("intent").is_some() && body.get("basis").is_none() {
        return Err(basis::required());
    }
    Ok(body)
}

async fn request(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
    retry: bool,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param(if retry { "draftId" } else { "objectiveId" }, key)?;
    let (expected, body) = if retry {
        let expected = write::expected(req.headers())?;
        let mut errors = vec![];
        if req
            .extensions()
            .get::<JsonBody>()
            .is_some_and(|v| !v.0.is_null())
        {
            input::check_keys(input::object(&req)?, &[], &mut errors);
        }
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        (Some(expected), json!({"expected":expected}))
    } else {
        (None, input_body(&req)?)
    };
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &body,
    )?;
    let (status, dto) = match idem.replay(&mut ctx.tx).await? {
        Some(prior) => prior,
        None => {
            let result = if let Some(expected) = expected {
                replace(&mut ctx, app, id, &key, expected).await?
            } else {
                let ids: Vec<String> = body
                    .get("requirementIds")
                    .map(|v| serde_json::from_value(v.clone()))
                    .transpose()
                    .map_err(|_| Problem::Internal)?
                    .unwrap_or_default();
                let pin = match (body["intent"]["prompt"].as_str(), body.get("basis")) {
                    (Some(prompt), Some(reviewed)) => Pin::Reviewed { prompt, reviewed },
                    _ => Pin::Legacy,
                };
                let draft = insert(
                    &mut ctx,
                    app,
                    id,
                    Selection {
                        objective: &key,
                        project: body["projectId"].as_str().ok_or(Problem::Internal)?,
                        agent: body["agentId"].as_str().ok_or(Problem::Internal)?,
                        requirements: &ids,
                        previous: None,
                        pin,
                    },
                )
                .await?;
                (StatusCode::CREATED, draft)
            };
            idem.store_status(&mut ctx.tx, result.0, &result.1).await?;
            result
        }
    };
    let draft = dto["id"].as_str().ok_or(Problem::Internal)?;
    let signing = app.work_key.as_deref().ok_or_else(|| {
        Problem::NotReadyDetail(
            "The worker envelope signing key is not configured on this deployment.".into(),
        )
    })?;
    ctx.tx.commit().await?;
    let c = change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: draft,
        kind: "plan_draft",
        version: 1,
    };
    let dispatcher = dispatch::Dispatcher {
        db: &app.db,
        execution: &app.execution,
        signing_key: signing.as_bytes(),
    };
    dispatcher.deliver_plan(&c, None).await?;
    let mut tx = c.transaction(&app.db).await?;
    let current = full(&mut tx, draft).await?;
    tx.commit().await?;
    write::response(status, current)
}

async fn replace(
    ctx: &mut TenantScope,
    app: &App,
    id: &RequestId,
    key: &str,
    expected: i64,
) -> Result<(StatusCode, Value), Problem> {
    let d = locked(&mut ctx.tx, key).await?;
    if d.try_get::<&str, _>("created_by")? != ctx.user
        && !matches!(ctx.role.as_str(), "owner" | "admin")
    {
        return Err(Problem::ForbiddenDetail(
            "Only the person who drafted this plan, or an owner or admin, can generate it again.",
        ));
    }
    let prior: Option<String> =
        sqlx::query_scalar("SELECT id::text FROM plan_drafts WHERE retry_of=$1::text::uuid")
            .bind(key)
            .fetch_optional(&mut *ctx.tx)
            .await?;
    if let Some(prior) = prior {
        return Ok((StatusCode::OK, full(&mut ctx.tx, &prior).await?));
    }
    check_version(&d, expected)?;
    let status: &str = d.try_get("status")?;
    if status != "failed" {
        return Err(Problem::LifecycleConflict(format!(
            "Only a plan whose generation failed can be generated again; this one is {status}."
        )));
    }
    let ids:Vec<String>=sqlx::query_scalar("SELECT requirement_id::text FROM plan_draft_requirements WHERE draft_id=$1::text::uuid ORDER BY position").bind(key).fetch_all(&mut *ctx.tx).await?;
    // ADR-0217: generating again keeps the founder's prompt; authority is checked as it is now.
    let prompt: Option<String> =
        sqlx::query_scalar("SELECT cowork_intent FROM plan_drafts WHERE id=$1::text::uuid")
            .bind(key)
            .fetch_one(&mut *ctx.tx)
            .await?;
    let objective = d.try_get("objective_id")?;
    let next = insert(
        ctx,
        app,
        id,
        Selection {
            objective,
            project: d.try_get("project_id")?,
            agent: d.try_get("agent_id")?,
            requirements: &ids,
            previous: Some(key),
            pin: prompt
                .as_deref()
                .map_or(Pin::Legacy, |prompt| Pin::Retried { prompt }),
        },
    )
    .await?;
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key,
        kind: "plan_draft",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "plan_draft.retried",
        "PlanDraftRetried",
        json!({"replacement":next["id"],"objectiveId":objective,"fromVersion":expected}),
        json!({"draftId":key,"replacementId":next["id"],"objectiveId":objective}),
    )
    .await?;
    Ok((StatusCode::CREATED, next))
}

struct Selection<'a> {
    objective: &'a str,
    project: &'a str,
    agent: &'a str,
    requirements: &'a [String],
    previous: Option<&'a str>,
    pin: Pin<'a>,
}

/// ADR-0217: what a draft pins besides its objective and requirements.
enum Pin<'a> {
    /// The objective page: no prompt, no basis (the original semantics).
    Legacy,
    /// A Cowork draft: the prompt and the preview basis the person reviewed.
    Reviewed {
        prompt: &'a str,
        reviewed: &'a Value,
    },
    /// Generated again from a failed Cowork draft: its prompt, against the basis true now.
    Retried { prompt: &'a str },
}

async fn insert(
    ctx: &mut TenantScope,
    app: &App,
    id: &RequestId,
    input: Selection<'_>,
) -> Result<Value, Problem> {
    let Selection {
        objective,
        project,
        agent,
        requirements,
        previous,
        pin,
    } = input;
    let snapshot =
        eligibility::for_create(&mut ctx.tx, app.pools.enabled, objective, project, agent).await?;
    // ADR-0217: the reviewed basis must be the caller's, for this selection, and still true.
    let (prompt, pinned) = match pin {
        Pin::Legacy => (None, None),
        Pin::Reviewed { prompt, reviewed } => {
            let binding = basis::Binding {
                tenant: &ctx.tenant,
                user: &ctx.user,
                objective,
                project,
                agent,
            };
            let fields = basis::verify(app, &binding, reviewed)?;
            let current = basis::of(&snapshot)?;
            basis::compare(&fields, &current)?;
            (Some(prompt), Some(current.to_string()))
        }
        Pin::Retried { prompt } => (Some(prompt), Some(basis::of(&snapshot)?.to_string())),
    };
    let o = &snapshot.objective;
    let a = &snapshot.agent;
    let company: &str = o.try_get("company_id")?;
    crate::resources::company_admission::require_open(&mut ctx.tx, company).await?;
    let version: i32 = o.try_get("version")?;
    let pool: Option<&str> = a.try_get("worker_pool_id")?;
    let selected=sqlx::query("SELECT id::text, key, status FROM requirements WHERE project_id=$1::text::uuid AND id=ANY($2::text[]::uuid[]) ORDER BY id FOR SHARE")
        .bind(project).bind(requirements).fetch_all(&mut *ctx.tx).await?;
    for rid in requirements {
        let r = selected
            .iter()
            .find(|r| r.get::<&str, _>("id") == rid)
            .ok_or_else(|| {
                Problem::MissingFields(
                    "A selected requirement was not found among the requirements of this project.",
                    json!([issue(
                        "requirementIds",
                        &format!("unknown requirement {rid}")
                    )]),
                )
            })?;
        let status: &str = r.try_get("status")?;
        if status != "agreed" {
            return Err(Problem::PlanConflict(
                "plan_requirement_unavailable",
                format!(
                    "{} is {status}; only agreed requirements can be planned against.",
                    r.try_get::<&str, _>("key")?
                ),
            ));
        }
    }
    let (draft,run):(String,String)=sqlx::query_as("INSERT INTO plan_drafts(tenant_id,company_id,objective_id,objective_version,objective_title,objective_description,
        project_id,project_name,agent_id,agent_version,planner_name,planner_instructions,model_routes,limits,planning_run_id,execution_route,created_by,updated_by,retry_of,worker_pool_id,cowork_intent,preview_basis)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7::text::uuid,$8,$9::text::uuid,$10,$11,$12,$13,$14::text::jsonb,gen_random_uuid(),'ledger',$15::text::uuid,$15::text::uuid,$16::text::uuid,$17::text::uuid,$18,$19::text::jsonb)
        RETURNING id::text,planning_run_id::text")
        .bind(&ctx.tenant).bind(company).bind(objective).bind(version).bind(o.try_get::<&str,_>("title")?).bind(o.try_get::<&str,_>("description")?)
        .bind(project).bind(&snapshot.project_name).bind(agent).bind(a.try_get::<i32,_>("version")?).bind(a.try_get::<&str,_>("name")?).bind(a.try_get::<&str,_>("instructions")?)
        .bind(&snapshot.routes).bind(snapshot.limits.to_string()).bind(&ctx.user).bind(previous).bind(pool).bind(prompt).bind(pinned).fetch_one(&mut *ctx.tx).await?;
    if !requirements.is_empty() {
        sqlx::query("INSERT INTO plan_draft_requirements(tenant_id,company_id,draft_id,requirement_id,position,requirement_version,key,statement)
            SELECT r.tenant_id,r.company_id,$1::text::uuid,r.id,(ids.pos-1)::int,r.version,r.key,r.statement FROM unnest($2::text[]) WITH ORDINALITY ids(rid,pos) JOIN requirements r ON r.id=ids.rid::uuid")
            .bind(&draft).bind(requirements).execute(&mut *ctx.tx).await?;
    }
    sqlx::query("INSERT INTO plan_dispatches(tenant_id,company_id,draft_id,planning_run_id,workflow_id,execution_route,created_by)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,'ledger',$6::text::uuid)")
        .bind(&ctx.tenant).bind(company).bind(&draft).bind(&run).bind(format!("plan-draft-{run}")).bind(&ctx.user).execute(&mut *ctx.tx).await?;
    // ADR-0223 §7: the skills this planning run is given (or not, and why), pinned by version and
    // digest against the planner's effective tools now, in the draft/dispatch transaction. A
    // retry is a new draft and resolves against current authority; a replay returns this draft.
    let tools =
        crate::resources::skills::versions::agent_tools(&mut ctx.tx, company, agent).await?;
    crate::resources::skills::intake::record_plan(
        &mut ctx.tx,
        &ctx.tenant,
        company,
        &draft,
        &run,
        agent,
        &tools,
    )
    .await?;
    // ADR-0222 §6: a Cowork draft is the composer's authorized use; remember the model it applies
    // (the planner's first route) for this person, planner and project. Nothing else is applied.
    if prompt.is_some() {
        crate::resources::assistant_settings::record_use(
            &mut ctx.tx,
            &ctx.tenant,
            company,
            &ctx.user,
            agent,
            Some(project),
            snapshot.routes.first().map(String::as_str),
            None,
            None,
        )
        .await?;
    }
    change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&draft,kind:"plan_draft",version:1}.record(&mut ctx.tx,"plan_draft.created","PlanDraftCreated",
        json!({"objectiveId":objective,"objectiveVersion":version,"projectId":project,"agentId":agent,"modelRoutes":snapshot.routes,"planningRunId":run,"requirementIds":requirements,"retryOf":previous,"workerPoolId":pool,"coworkIntent":prompt.is_some()}),
        json!({"draftId":draft,"objectiveId":objective,"projectId":project})).await?;
    full(&mut ctx.tx, &draft).await
}
