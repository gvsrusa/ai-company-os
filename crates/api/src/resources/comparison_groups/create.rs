//! Previewing and starting a comparison group.
//!
//! - `POST /v1/tasks/{task_id}/comparison-groups/preview`: the brief both attempts would receive
//!   (pinned by the task's version and digest), each attempt's employee, model routes and
//!   effective reservation (its cap, never above the company's per-run ceiling), the joint
//!   headroom, and the refusal that would stop the start. Records nothing.
//! - `POST /v1/tasks/{task_id}/comparison-groups`: with the preview's brief revision and digest,
//!   starts both attempts in one transaction or neither. The client request id makes a replayed
//!   start return the same group.
use super::{
    Brief, CAP_MAX_MICROS, brief, client_id, coded, digest, headroom, headroom_dto, insufficient,
    label, read, scope, sha256, uuid_param,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{
        TenantScope, change::Change, dispatch, input, readiness, runtime_config, tasks,
        valid_dto_uuid,
    },
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};
use sqlx::Row;

struct AttemptInput {
    agent: String,
    cap: i64,
}

fn attempts_input(body: &Map<String, Value>, errors: &mut Vec<Value>) -> Vec<AttemptInput> {
    let mut out = vec![];
    match body.get("attempts").and_then(Value::as_array) {
        Some(list) if list.len() == 2 => {
            for (i, v) in list.iter().enumerate() {
                let at = format!("attempts.{i}.");
                let Some(o) = v.as_object() else {
                    errors.push(issue(
                        &format!("attempts.{i}"),
                        "Expected {agentId, capMicros}",
                    ));
                    continue;
                };
                let agent = match o.get("agentId").and_then(Value::as_str) {
                    Some(s) if valid_dto_uuid(s) => s.to_ascii_lowercase(),
                    _ => {
                        errors.push(issue(&format!("{at}agentId"), "Invalid UUID"));
                        String::new()
                    }
                };
                let cap = match o.get("capMicros").and_then(Value::as_i64) {
                    Some(c) if (1..=CAP_MAX_MICROS).contains(&c) => c,
                    _ => {
                        errors.push(issue(
                            &format!("{at}capMicros"),
                            "Expected a positive whole number of micro-dollars up to 1000000000000",
                        ));
                        0
                    }
                };
                input::check_keys(o, &["agentId", "capMicros"], errors);
                out.push(AttemptInput { agent, cap });
            }
        }
        _ => errors.push(issue("attempts", "Expected exactly two attempts")),
    }
    out
}

/// Each attempt's employee (name, routes) and effective reservation, and the first refusal.
struct Plan {
    attempts: Vec<Value>,
    caps: Vec<i64>,
    refusal: Option<Problem>,
}

async fn plan(
    app: &App,
    ctx: &mut TenantScope,
    b: &Brief,
    attempts: &[AttemptInput],
) -> Result<Plan, Problem> {
    let policy = runtime_config::policy(&mut ctx.tx, &b.company).await?;
    let ceiling = policy["maxCostMicros"].as_i64().unwrap_or(i64::MAX);
    let mut refusal = b
        .refusal(&mut ctx.tx)
        .await?
        .map(|(code, why)| coded(code, why));
    let parent = readiness::task_row(&mut ctx.tx, &b.task, false).await?;
    let mut out = vec![];
    let mut caps = vec![];
    for (i, a) in attempts.iter().enumerate() {
        let ordinal = (i + 1) as i16;
        let employee = readiness::employee(&mut ctx.tx, &b.company, &a.agent, false).await?;
        let cap = a.cap.min(ceiling);
        caps.push(cap);
        let Some(e) = employee else {
            refusal.get_or_insert_with(|| {
                coded(
                    "comparison_unavailable",
                    format!(
                        "Attempt {}: that AI employee is not in this company.",
                        label(ordinal)
                    ),
                )
            });
            out.push(
                json!({"ordinal": ordinal, "label": label(ordinal), "agentId": a.agent,
                "agentName": null, "modelRoutes": [], "capMicros": cap}),
            );
            continue;
        };
        if refusal.is_none() {
            // The parent stands in for the child task: same brief, repository and readiness.
            let assessed =
                readiness::assess(ctx, &b.task, &parent, &a.agent, &e, app.pools.enabled).await?;
            if let Some(p) = assessed.start_refusal {
                let (_, _, why) = p.description();
                refusal = Some(coded(
                    "comparison_unavailable",
                    format!("Attempt {} cannot start: {why}", label(ordinal)),
                ));
            }
        }
        out.push(
            json!({"ordinal": ordinal, "label": label(ordinal), "agentId": a.agent,
            "agentName": e.try_get::<&str,_>("name")?,
            "modelRoutes": e.try_get::<Vec<String>,_>("model_routes")?, "capMicros": cap}),
        );
    }
    Ok(Plan {
        attempts: out,
        caps,
        refusal,
    })
}

pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    req: Request,
) -> Response {
    preview_inner(&app, task, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn preview_inner(app: &App, task: String, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.read").await?;
    let task = uuid_param("taskId", &task)?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let attempts = attempts_input(body, &mut errors);
    input::check_keys(body, &["attempts"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let b = brief(&mut ctx.tx, &task, false).await?;
    let p = plan(app, &mut ctx, &b, &attempts).await?;
    let required: i64 = p.caps.iter().sum();
    let room = headroom(&mut ctx.tx, &b.company, &b.project, None).await?;
    let refusal = match &p.refusal {
        Some(e) => {
            let (_, code, why) = e.description();
            Some(json!({"code": code, "message": why}))
        }
        None => insufficient(room, required)
            .map(|why| json!({"code": "comparison_headroom_insufficient", "message": why})),
    };
    let dto = json!({
        "brief": b.dto(),
        "inputDigest": b.input_digest,
        "attempts": p.attempts,
        "groupCapMicros": required,
        "headroom": headroom_dto(room, required),
        "refusal": refusal,
    });
    ctx.tx.commit().await?;
    Ok(Entity(dto).into_response())
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    req: Request,
) -> Response {
    create_inner(&app, &id, task, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

/// One comparison child task: a copy of the parent's brief on its repository, made ready on the
/// starter's authority (as the comparison start is), recorded as created and transitioned.
async fn child_task(
    ctx: &mut TenantScope,
    id: &RequestId,
    b: &Brief,
    group: &str,
    ordinal: i16,
) -> Result<String, Problem> {
    let task: String = sqlx::query_scalar(
        "INSERT INTO tasks (tenant_id, company_id, project_id, title, description, acceptance_criteria,
            repository_id, reviewer_user_id, source, source_ref, created_by)
         SELECT tenant_id, company_id, project_id, title, description, acceptance_criteria,
            repository_id, reviewer_user_id, 'comparison', 'comparison-group:'||$2, auth.current_user_id()
           FROM tasks WHERE id=$1::text::uuid
         RETURNING id::text",
    )
    .bind(&b.task)
    .bind(group)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let change = Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &task,
        kind: "task",
        version: 1,
    };
    change
        .record(
            &mut ctx.tx,
            "task.created",
            "TaskCreated",
            json!({"projectId": b.project, "title": b.title, "source": "comparison",
                "comparisonGroupId": group, "attempt": label(ordinal)}),
            json!({"taskId": task, "projectId": b.project}),
        )
        .await?;
    let reason = format!("comparison attempt {} of task {}", label(ordinal), b.task);
    sqlx::query("UPDATE tasks SET state='ready' WHERE id=$1::text::uuid AND state='proposed'")
        .bind(&task)
        .execute(&mut *ctx.tx)
        .await?;
    sqlx::query(
        "INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, 'proposed', 'ready', 'human', $4::text::uuid, $5, $6::text::uuid)",
    )
    .bind(&ctx.tenant)
    .bind(&b.company)
    .bind(&task)
    .bind(&ctx.user)
    .bind(&reason)
    .bind(&id.0)
    .execute(&mut *ctx.tx)
    .await?;
    change
        .record(
            &mut ctx.tx,
            "task.ready",
            "TaskTransitioned",
            json!({"from":"proposed","to":"ready","reason":reason,"unblockedDependents":[],
                "comparisonGroupId": group}),
            json!({"taskId": task, "from": "proposed", "to": "ready"}),
        )
        .await?;
    Ok(task)
}

async fn create_inner(
    app: &App,
    id: &RequestId,
    task: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let task = uuid_param("taskId", &task)?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let client = match body.get("clientRequestId").and_then(Value::as_str) {
        Some(s) if client_id(s) => s.to_owned(),
        _ => {
            errors.push(issue(
                "clientRequestId",
                "Expected 8-128 characters of letters, digits and . _ : -",
            ));
            String::new()
        }
    };
    let revision = match body.get("briefRevision").and_then(Value::as_i64) {
        Some(v) if (1..=i64::from(i32::MAX)).contains(&v) => v as i32,
        _ => {
            errors.push(issue(
                "briefRevision",
                "Expected the task version the preview showed",
            ));
            0
        }
    };
    let pinned = match body.get("briefDigest").and_then(Value::as_str) {
        Some(s) if digest(s) => s.to_owned(),
        _ => {
            errors.push(issue("briefDigest", "Expected sha256:<64 lowercase hex>"));
            String::new()
        }
    };
    let attempts = attempts_input(body, &mut errors);
    input::check_keys(
        body,
        &[
            "clientRequestId",
            "briefRevision",
            "briefDigest",
            "attempts",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let key = app.work_key.as_deref().ok_or_else(|| {
        Problem::NotReadyDetail(
            "The worker envelope signing key is not configured on this deployment.".into(),
        )
    })?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('comparison_task:' || $1, 0))")
        .bind(&task)
        .execute(&mut *ctx.tx)
        .await?;
    let request = sha256(
        &json!([
            "comparison v1",
            task,
            revision,
            pinned,
            attempts
                .iter()
                .map(|a| json!([a.agent, a.cap]))
                .collect::<Vec<_>>()
        ])
        .to_string(),
    );
    let previous: Option<(String, String)> = sqlx::query_as(
        "SELECT id::text, request_digest FROM comparison_groups
          WHERE task_id=$1::text::uuid AND client_request_id=$2",
    )
    .bind(&task)
    .bind(&client)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((group, stored)) = previous {
        if stored != request {
            return Err(coded(
                "comparison_key_reused",
                "This client request id already started a different comparison; nothing was started. Use a new id for a new comparison.",
            ));
        }
        let dto = read::group(&mut ctx, &group).await?;
        ctx.tx.commit().await?;
        return Ok((StatusCode::OK, Entity(dto)).into_response());
    }
    let b = brief(&mut ctx.tx, &task, true).await?;
    if b.revision != revision || b.digest != pinned {
        return Err(Problem::PreconditionFailed(
            "The task's brief changed since the preview. Review the brief again before starting the comparison.",
            Some(b.revision),
        ));
    }
    let p = plan(app, &mut ctx, &b, &attempts).await?;
    if let Some(refusal) = p.refusal {
        return Err(refusal);
    }
    // The lock admission takes for this company's spend: no other admission or comparison can use
    // the same headroom until this transaction ends.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('aicos-admission-spend:'||$1,0))")
        .bind(&b.company)
        .execute(&mut *ctx.tx)
        .await?;
    let required: i64 = p.caps.iter().sum();
    if let Some(why) = insufficient(
        headroom(&mut ctx.tx, &b.company, &b.project, None).await?,
        required,
    ) {
        return Err(coded("comparison_headroom_insufficient", why));
    }
    let group = uuid::Uuid::new_v4().to_string();
    let mut started = vec![];
    for (i, a) in attempts.iter().enumerate() {
        let ordinal = (i + 1) as i16;
        let child = child_task(&mut ctx, id, &b, &group, ordinal).await?;
        readiness::task_row(&mut ctx.tx, &child, true).await?;
        let run = tasks::start_plan_task(
            app,
            &mut ctx,
            id,
            &child,
            &json!({"agentId": a.agent, "comparisonCapMicros": p.caps[i]}),
            None,
        )
        .await?;
        let run = run["id"].as_str().ok_or(Problem::Internal)?.to_owned();
        let reserved: i64 = sqlx::query_scalar(
            "SELECT (limits->>'maxCostMicros')::bigint FROM agent_runs WHERE id=$1::text::uuid",
        )
        .bind(&run)
        .fetch_one(&mut *ctx.tx)
        .await?;
        started.push((ordinal, a.agent.clone(), child, run, reserved));
    }
    // Both runs exist; their actual reservations must fit together.
    let actual: i64 = started.iter().map(|s| s.4).sum();
    if let Some(why) = insufficient(
        headroom(&mut ctx.tx, &b.company, &b.project, None).await?,
        actual,
    ) {
        return Err(coded("comparison_headroom_insufficient", why));
    }
    sqlx::query(
        "INSERT INTO comparison_groups (id, tenant_id, company_id, project_id, task_id, brief_revision,
            brief_digest, criteria, input_digest, cap_micros, client_request_id, request_digest, created_by)
         VALUES ($1::text::uuid, auth.current_tenant_id(), $2::text::uuid, $3::text::uuid, $4::text::uuid,
            $5, $6, $7::text::jsonb, $8, $9, $10, $11, auth.current_user_id())",
    )
    .bind(&group)
    .bind(&b.company)
    .bind(&b.project)
    .bind(&b.task)
    .bind(b.revision)
    .bind(&b.digest)
    .bind(b.criteria.to_string())
    .bind(&b.input_digest)
    .bind(actual)
    .bind(&client)
    .bind(&request)
    .execute(&mut *ctx.tx)
    .await
    .map_err(|e| {
        if e.as_database_error().is_some_and(|d| d.is_unique_violation()) {
            coded(
                "comparison_group_running",
                "This task already has a running comparison. Select a result or stop it first.",
            )
        } else {
            e.into()
        }
    })?;
    for (ordinal, agent, child, run, reserved) in &started {
        sqlx::query(
            "INSERT INTO comparison_attempts (tenant_id, company_id, project_id, group_id, ordinal,
                agent_id, child_task_id, run_id, staging_namespace, reserved_micros, input_digest)
             VALUES (auth.current_tenant_id(), $1::text::uuid, $2::text::uuid, $3::text::uuid, $4,
                $5::text::uuid, $6::text::uuid, $7::text::uuid,
                'comparison/' || $3 || '/' || $4::text, $8, $9)",
        )
        .bind(&b.company)
        .bind(&b.project)
        .bind(&group)
        .bind(ordinal)
        .bind(agent)
        .bind(child)
        .bind(run)
        .bind(reserved)
        .bind(&b.input_digest)
        .execute(&mut *ctx.tx)
        .await?;
    }
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &group,
        kind: "comparison_group",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "comparison_group.started",
        "ComparisonGroupStarted",
        json!({"taskId": b.task, "briefRevision": b.revision, "briefDigest": b.digest,
            "capMicros": actual,
            "attempts": started.iter().map(|s| json!({"label": label(s.0), "agentId": s.1,
                "taskId": s.2, "runId": s.3, "reservedMicros": s.4})).collect::<Vec<_>>()}),
        json!({"comparisonGroupId": group, "taskId": b.task}),
    )
    .await?;
    let dto = read::group(&mut ctx, &group).await?;
    ctx.tx.commit().await?;
    // Committed together; each run is now admitted and started as usual. A delivery that fails
    // here stays pending for the dispatch reconciler.
    let dispatcher = dispatch::Dispatcher {
        db: &app.db,
        execution: &app.execution,
        signing_key: key.as_bytes(),
    };
    for (_, _, _, run, _) in &started {
        let change = Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: run,
            kind: "agent_run",
            version: 1,
        };
        if dispatcher.deliver(&change, None).await.is_err() {
            eprintln!("run {run} of comparison group {group} awaits dispatch recovery");
        }
    }
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}
