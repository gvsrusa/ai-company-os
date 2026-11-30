use super::*;
use crate::idempotency::PostKey;
use axum::http::StatusCode;
use chrono::{DateTime, Duration, Utc};

pub(in crate::resources::plans) async fn launch(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    submit(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

struct Checked {
    item: Value,
    reasons: Vec<Value>,
    head: Option<String>,
}

fn reason(code: &str, message: &str) -> Value {
    json!({"code":code,"message":message})
}
fn domain_reason(e: Problem) -> Result<Value, Problem> {
    match e {
        Problem::Internal | Problem::Unavailable => Err(e),
        other => {
            let (_, code, detail) = other.description();
            Ok(reason(code, detail))
        }
    }
}
fn refused(task: &str, reasons: &[Value]) -> Value {
    json!({"taskId":task,"outcome":"refused","runId":null,"intentId":null,"reasons":reasons})
}

async fn check(app: &App, ctx: &mut TenantScope, item: &Value) -> Result<Vec<Value>, Problem> {
    let task = item["taskId"].as_str().ok_or(Problem::Internal)?;
    let agent = item["agentId"].as_str().ok_or(Problem::Internal)?;
    let t = readiness::task_row(&mut ctx.tx, task, false).await?;
    let employee = readiness::employee(&mut ctx.tx, t.try_get("company_id")?, agent, false)
        .await?
        .ok_or(Problem::MissingDetail(
            "The agent was not found in this company.",
        ))?;
    let preview = readiness::assess(ctx, task, &t, agent, &employee, app.pools.enabled)
        .await?
        .preview;
    Ok(preview["reasons"]
        .as_array()
        .ok_or(Problem::Internal)?
        .iter()
        .filter(|r| {
            r["blocking"] == true && r["code"] != "task_not_ready" && r["code"] != "dependency_open"
        })
        .map(|r| json!({"code":r["code"],"message":r["message"]}))
        .collect())
}

async fn submit(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let draft = uuid_param("draftId", key)?;
    let items = fields::parse(&req)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &json!({"items":items}),
    )?;
    if let Some(stored) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((stored.0, Entity(stored.1)).into_response());
    }
    sqlx::query("SELECT 1 FROM plan_drafts WHERE id=$1::text::uuid")
        .bind(&draft)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let mut work = vec![];
    for item in items {
        let mut reasons = match check(app, &mut ctx, &item).await {
            Ok(reasons) => reasons,
            Err(e) => vec![domain_reason(e)?],
        };
        let provider = if let Some(key) = item["baselineCheckId"].as_str() {
            match tasks::ProviderHead::load(app, &mut ctx, key).await {
                Ok(p) => p,
                Err(e) => {
                    let r = domain_reason(e)?;
                    if reasons.is_empty() {
                        reasons.push(r);
                    }
                    None
                }
            }
        } else {
            None
        };
        work.push((item, reasons, provider));
    }
    ctx.tx.commit().await?;
    let mut checked = vec![];
    for (item, reasons, provider) in work {
        let head = match provider {
            Some(provider) => provider.read(app).await,
            None => None,
        };
        checked.push(Checked {
            item,
            reasons,
            head,
        });
    }
    let c = Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &draft,
        kind: "plan_draft",
        version: 1,
    };
    ctx.tx = c.transaction(&app.db).await?;
    if let Some(stored) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((stored.0, Entity(stored.1)).into_response());
    }
    let (result, runs) = apply(app, &mut ctx, id, &draft, &checked).await?;
    let key = app.work_key.as_deref();
    if !runs.is_empty() && key.is_none() {
        return Err(Problem::NotReadyDetail(
            "The worker envelope signing key is not configured on this deployment.".into(),
        ));
    }
    idem.store_status(&mut ctx.tx, StatusCode::OK, &result)
        .await?;
    ctx.tx.commit().await?;
    let mut failure = None;
    if let Some(key) = key {
        let dispatcher = dispatch::Dispatcher {
            db: &app.db,
            execution: &app.execution,
            signing_key: key.as_bytes(),
        };
        for run in runs {
            let c = Change {
                tenant: &ctx.tenant,
                user: &ctx.user,
                id,
                key: &run,
                kind: "agent_run",
                version: 1,
            };
            if let Err(e) = dispatcher.deliver(&c, None).await {
                failure.get_or_insert(e);
            }
        }
    }
    if let Some(e) = failure {
        return Err(e);
    }
    Ok(Entity(result).into_response())
}

async fn apply(
    app: &App,
    ctx: &mut TenantScope,
    id: &RequestId,
    draft: &str,
    checked: &[Checked],
) -> Result<(Value, Vec<String>), Problem> {
    let d = locked(&mut ctx.tx, draft).await?;
    let status: &str = d.try_get("status")?;
    if status != "applied" {
        return Err(Problem::LifecycleConflict(format!(
            "Only an applied plan can be launched; this one is {status}. Applying creates the tasks; it starts nothing."
        )));
    }
    let rows=sqlx::query("SELECT p.created_task_id::text AS task,p.position,l.run_id::text,l.intent_id::text,l.task_id IS NOT NULL AS launched
        FROM plan_draft_tasks p LEFT JOIN plan_draft_launches l ON l.draft_id=p.draft_id AND l.task_id=p.created_task_id
        WHERE p.draft_id=$1::text::uuid AND p.created_task_id IS NOT NULL").bind(draft).fetch_all(&mut *ctx.tx).await?;
    let by_task: HashMap<_, _> = rows.iter().map(|r| (r.get::<&str, _>("task"), r)).collect();
    let mut order = vec![];
    let mut todo = vec![];
    for (i, work) in checked.iter().enumerate() {
        let key = work.item["taskId"].as_str().ok_or(Problem::Internal)?;
        let row = by_task.get(key).ok_or_else(|| {
            Problem::ValidationDetail(
                "Only tasks created by this plan can be launched.".into(),
                json!([issue(
                    "items",
                    &format!("task {key} was not created by this plan")
                )]),
            )
        })?;
        order.push((row.try_get::<i32, _>("position")?, i, key, *row));
        if !row.try_get::<bool, _>("launched")? {
            todo.push(key);
        }
    }
    let rows=sqlx::query("SELECT id::text,title,state,version FROM tasks WHERE id=ANY($1::text[]::uuid[]) ORDER BY tasks.id FOR UPDATE").bind(&todo).fetch_all(&mut *ctx.tx).await?;
    let locked: HashMap<_, _> = rows.iter().map(|r| (r.get::<&str, _>("id"), r)).collect();
    for (index, work) in checked.iter().enumerate() {
        let task = order[index].2;
        if !order[index].3.try_get::<bool, _>("launched")? {
            let t = locked.get(task).ok_or(Problem::Missing)?;
            let version: i32 = t.try_get("version")?;
            let expected = work.item["expectedVersion"]
                .as_f64()
                .ok_or(Problem::Internal)? as i64;
            if i64::from(version) != expected {
                return Err(Problem::PlanVersionChanged(
                    format!(
                        "\"{}\" changed since you reviewed it (version {expected}, now {version}). Reload and review it again; nothing was launched.",
                        t.try_get::<&str, _>("title")?
                    ),
                    Some(version),
                ));
            }
        }
    }
    order.sort_by_key(|entry| entry.0);
    let mut results = vec![Value::Null; checked.len()];
    let mut runs = vec![];
    let mut metadata = vec![];
    let mut started = vec![];
    let mut authorized = vec![];
    for (_, i, task, prior) in order {
        let work = &checked[i];
        let outcome = if prior.try_get("launched")? {
            json!({"taskId":task,"outcome":"already_launched","runId":prior.try_get::<Option<&str>,_>("run_id")?,"intentId":prior.try_get::<Option<&str>,_>("intent_id")?,"reasons":[]})
        } else {
            let t = locked.get(task).ok_or(Problem::Internal)?;
            let state: &str = t.try_get("state")?;
            if !matches!(state, "proposed" | "ready") {
                refused(
                    task,
                    &[reason(
                        "task_not_ready",
                        &format!(
                            "The task is {}; only a proposed or ready task can be launched.",
                            state.replacen('_', " ", 1)
                        ),
                    )],
                )
            } else if !work.reasons.is_empty() {
                refused(task, &work.reasons)
            } else {
                sqlx::query("SAVEPOINT plan_launch")
                    .execute(&mut *ctx.tx)
                    .await?;
                let outcome = match one(app, ctx, id, draft, task, t.try_get("title")?, work).await
                {
                    Ok(outcome) => outcome,
                    Err(e) => {
                        sqlx::query("ROLLBACK TO SAVEPOINT plan_launch")
                            .execute(&mut *ctx.tx)
                            .await?;
                        refused(task, &[domain_reason(e)?])
                    }
                };
                sqlx::query("RELEASE SAVEPOINT plan_launch")
                    .execute(&mut *ctx.tx)
                    .await?;
                outcome
            }
        };
        match outcome["outcome"].as_str() {
            Some("started") => {
                started.push(task);
                runs.push(
                    outcome["runId"]
                        .as_str()
                        .ok_or(Problem::Internal)?
                        .to_owned(),
                );
            }
            Some("authorized") => authorized.push(task),
            _ => {}
        }
        let codes: Vec<_> = outcome["reasons"]
            .as_array()
            .ok_or(Problem::Internal)?
            .iter()
            .map(|r| &r["code"])
            .collect();
        metadata.push(json!({"taskId":task,"outcome":outcome["outcome"],"runId":outcome["runId"],"intentId":outcome["intentId"],"codes":codes,
            "testRepair":work.item["testRepair"]==true,"publishOnlyIfGreen":work.item["publishOnlyIfGreen"]==true,"repositoryChangeRequired":work.item["repositoryChangeRequired"]==true,"baselineCheckId":work.item["baselineCheckId"]}));
        results[i] = outcome;
    }
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: draft,
        kind: "plan_draft",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "plan_draft.launched",
        "PlanDraftLaunched",
        json!({"items":metadata}),
        json!({"draftId":draft,"started":started,"authorized":authorized}),
    )
    .await?;
    Ok((json!({"draftId":draft,"items":results}), runs))
}

async fn one(
    app: &App,
    ctx: &mut TenantScope,
    id: &RequestId,
    draft: &str,
    task: &str,
    title: &str,
    work: &Checked,
) -> Result<Value, Problem> {
    let item = &work.item;
    if let Some(repo) = item["repositoryId"].as_str() {
        tasks::attach_for_plan(ctx, id, task, repo, draft).await?;
    }
    let t = readiness::task_row(&mut ctx.tx, task, true).await?;
    let waits = readiness::open_dependency(&mut ctx.tx, task).await?;
    let (outcome, run, intent, reasons) = if let Some(w) = waits {
        let dep: &str = w.try_get("title")?;
        if item["baselineCheckId"].is_string() {
            return Err(Problem::PlanConflict(
                "baseline_start_unavailable",
                format!(
                    "\"{title}\" now waits for \"{dep}\", so it cannot start now from the tested revision; nothing was authorized for it. Launch it without the tested revision to authorize a start once that work is accepted."
                ),
            ));
        }
        let expiry = match item["expiresAt"].as_str() {
            Some(s) => aicos_stop_reports::report_timestamp_millis(s)
                .and_then(DateTime::from_timestamp_millis)
                .ok_or(Problem::Internal)?,
            None => Utc::now() + Duration::days(7) - Duration::minutes(1),
        };
        let intent = tasks::authorize_run(
            ctx,
            id,
            task,
            item,
            expiry,
            app.pools.enabled,
            tasks::AuthorizationMode::Plan(draft),
        )
        .await?;
        (
            "authorized",
            Value::Null,
            intent["id"].clone(),
            vec![reason(
                "dependency_open",
                &format!("Starts when \"{dep}\" and any other work it waits for is accepted."),
            )],
        )
    } else {
        let actor = ctx.user.clone();
        tasks::mark_ready(
            ctx,
            id,
            task,
            &t,
            tasks::Ready {
                actor: &actor,
                reason: &format!("ready: execution authorized from plan draft {draft}"),
                link: Some(("draftId", draft)),
            },
        )
        .await?;
        let run = tasks::start_plan_task(app, ctx, id, task, item, work.head.as_deref()).await?;
        ("started", run["id"].clone(), Value::Null, vec![])
    };
    sqlx::query("INSERT INTO plan_draft_launches(tenant_id,company_id,draft_id,task_id,task_version,agent_id,repository_id,outcome,run_id,intent_id,created_by) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid,$7::text::uuid,$8,$9::text::uuid,$10::text::uuid,$11::text::uuid)")
        .bind(&ctx.tenant).bind(t.try_get::<&str,_>("company_id")?).bind(draft).bind(task).bind(item["expectedVersion"].as_f64().ok_or(Problem::Internal)? as i32)
        .bind(item["agentId"].as_str()).bind(item["repositoryId"].as_str()).bind(outcome).bind(run.as_str()).bind(intent.as_str()).bind(&ctx.user).execute(&mut *ctx.tx).await.map_err(|e|{
            if e.as_database_error().is_some_and(|e|e.is_unique_violation()){Problem::ResourceConflict("This task already has a run in progress or an active run authorization.")}else{e.into()}
        })?;
    Ok(
        json!({"taskId":task,"outcome":outcome,"runId":run,"intentId":intent,"reasons":reasons,
        "publishOnlyIfGreen":item["publishOnlyIfGreen"]==true,"repositoryChangeRequired":item["repositoryChangeRequired"]==true}),
    )
}
