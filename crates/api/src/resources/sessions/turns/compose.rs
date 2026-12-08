//! Composer aids, the reviewed effect of a turn and its confirmation.
use super::*;
use crate::resources::{
    TenantScope, change::Change, company_admission, dispatch, readiness, tasks,
};

const TASKS_MAX: i64 = 50;
const EMPLOYEES_MAX: i64 = 50;
const PLANS_MAX: i64 = 20;
const HISTORY_MAX: i64 = 20;
const SUGGESTIONS_MAX: usize = 3;

const RUN_DESCRIPTION: &str = "Starts one governed run: the AI employee works on the task under the company's execution policy, within the maximum charge shown, and its model, tool and plan events stream into this session.";

/// The caller's role on a session of the current tenant (`owner`, `manager`, `participant`).
async fn role(tx: &mut Tx, tenant: &str, sid: &str) -> Result<Option<String>, Problem> {
    Ok(
        sqlx::query_scalar("SELECT auth.cowork_session_role($1::text::uuid,$2::text::uuid)")
            .bind(tenant)
            .bind(sid)
            .fetch_one(&mut **tx)
            .await?,
    )
}

/// `GET /v1/cowork-sessions/{session_id}/turn-actions` (project.read): the commands the caller
/// may run here and why not otherwise, the records they can name, editable prompt suggestions
/// built from the project's ready tasks, and the caller's own earlier messages in this session
/// (their input history, never anybody else's).
pub(super) async fn actions(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    headers: HeaderMap,
) -> Response {
    read_actions(&app, &headers, &session)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn read_actions(app: &App, headers: &HeaderMap, session: &str) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let sid = uuid_param("sessionId", session)?;
    let s = records::session(&mut ctx.tx, &sid, false).await?;
    let my_role = role(&mut ctx.tx, &ctx.tenant, &sid).await?;
    let tasks: Vec<(String, String)> = sqlx::query_as(
        "SELECT id::text,title FROM tasks WHERE project_id=$1::text::uuid AND state='ready'
          ORDER BY created_at DESC,id LIMIT $2",
    )
    .bind(&s.project)
    .bind(TASKS_MAX)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let employees: Vec<(String, String)> = sqlx::query_as(
        "SELECT id::text,name FROM agents WHERE company_id=$1::text::uuid AND status='active'
          ORDER BY name,id LIMIT $2",
    )
    .bind(&s.company)
    .bind(EMPLOYEES_MAX)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let plans: Vec<(String, i32, String)> = sqlx::query_as(
        "SELECT id::text,version,objective_title FROM plan_drafts
          WHERE project_id=$1::text::uuid AND status IN ('draft','ready','applied')
          ORDER BY created_at DESC,id LIMIT $2",
    )
    .bind(&s.project)
    .bind(PLANS_MAX)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let history: Vec<String> = sqlx::query_scalar(
        "SELECT body FROM cowork_session_messages
          WHERE session_id=$1::text::uuid AND author_id=$2::text::uuid
          ORDER BY sequence DESC LIMIT $3",
    )
    .bind(&sid)
    .bind(&ctx.user)
    .bind(HISTORY_MAX)
    .fetch_all(&mut *ctx.tx)
    .await?;
    ctx.tx.commit().await?;
    let reason = if my_role.is_none() {
        Some("You have no role in this session.")
    } else if !aicos_authz::can(&ctx.role, "run.start") {
        Some("Starting work needs an owner, admin or member role in this organization.")
    } else if tasks.is_empty() {
        Some("No task of this project is ready to run.")
    } else if employees.is_empty() {
        Some("This company has no active AI employee.")
    } else {
        None
    };
    let suggestions: Vec<Value> = if reason.is_none() {
        tasks
            .iter()
            .take(SUGGESTIONS_MAX)
            .map(|(id, title)| {
                json!({"id":format!("run:{id}"),
                       "text":format!("Please work on “{title}”. When you finish, say what changed and what is left."),
                       "command":{"name":"run","taskId":id}})
            })
            .collect()
    } else {
        Vec::new()
    };
    Ok(Entity(json!({
        "sessionId": sid,
        "revision": s.revision,
        "role": my_role,
        "actions": [{
            "name": "run",
            "usage": "/run",
            "label": "Run a task",
            "description": RUN_DESCRIPTION,
            "scope": "project",
            "eligible": reason.is_none(),
            "reason": reason,
        }],
        "tasks": tasks.iter().map(|(id, title)| json!({"id":id,"title":title})).collect::<Vec<_>>(),
        "employees": employees.iter().map(|(id, name)| json!({"id":id,"name":name})).collect::<Vec<_>>(),
        "plans": plans.iter().map(|(id, v, t)| json!({"id":id,"version":v,"title":t})).collect::<Vec<_>>(),
        "suggestions": suggestions,
        "inputHistory": history,
    }))
    .into_response())
}

/// The reviewed effect of one command in one session, as it stands now.
struct Effect {
    json: Value,
    digest: String,
    refusal: Option<Problem>,
    tools: Vec<String>,
    max_charge: i64,
    plan: Option<(String, i32)>,
    pins: Vec<Value>,
}

fn not_here(path: &str, why: &str) -> Problem {
    Problem::ValidationDetail(
        "The command names a record that is not in this session's project. Nothing ran.".into(),
        json!([issue(path, why)]),
    )
}

async fn evaluate(
    app: &App,
    ctx: &mut TenantScope,
    s: &records::Session,
    sid: &str,
    cmd: &Command,
    pins: &[Pin],
) -> Result<Effect, Problem> {
    let t = match readiness::task_row(&mut ctx.tx, &cmd.task, false).await {
        Ok(t) => t,
        Err(Problem::Missing) => {
            return Err(not_here(
                "command.taskId",
                "No such task in this session's project",
            ));
        }
        Err(e) => return Err(e),
    };
    use sqlx::Row;
    if t.try_get::<&str, _>("project_id")? != s.project {
        return Err(not_here(
            "command.taskId",
            "No such task in this session's project",
        ));
    }
    let task_title: String = sqlx::query_scalar("SELECT title FROM tasks WHERE id=$1::text::uuid")
        .bind(&cmd.task)
        .fetch_one(&mut *ctx.tx)
        .await?;
    let Some(a) = readiness::employee(&mut ctx.tx, &s.company, &cmd.agent, false).await? else {
        return Err(not_here(
            "command.agentId",
            "No such AI employee in this session's company",
        ));
    };
    let plan = match &cmd.plan {
        None => None,
        Some(p) => {
            let row: Option<(i32, String)> = sqlx::query_as(
                "SELECT version,objective_title FROM plan_drafts
                  WHERE id=$1::text::uuid AND project_id=$2::text::uuid",
            )
            .bind(p)
            .bind(&s.project)
            .fetch_optional(&mut *ctx.tx)
            .await?;
            let Some((version, title)) = row else {
                return Err(not_here(
                    "command.planDraftId",
                    "No such plan draft in this session's project",
                ));
            };
            Some((p.clone(), version, title))
        }
    };
    let assessment =
        readiness::assess(ctx, &cmd.task, &t, &cmd.agent, &a, app.pools.enabled).await?;
    let mut refusal = assessment.start_refusal;
    if refusal.is_none()
        && let Err(p) = company_admission::require_open(&mut ctx.tx, &s.company).await
    {
        refusal = Some(p);
    }
    let preview = assessment.preview;
    let tools: Vec<String> =
        serde_json::from_value(preview["effectiveTools"].clone()).map_err(|_| Problem::Internal)?;
    // 07d: the session subset narrows the employee's MCP tools for this session.
    let tools = super::super::mcp_selection::narrow(&mut ctx.tx, sid, &cmd.agent, tools).await?;
    let routes = preview["modelRoutes"].clone();
    let max_charge = preview["limits"]["maxCostMicros"]
        .as_i64()
        .ok_or(Problem::Internal)?;
    let revision = tool_revision(&tools);
    let mut sorted = tools.clone();
    sorted.sort();
    let canonical = json!({
        "v": 1,
        "command": "run",
        "taskId": cmd.task,
        "agentId": cmd.agent,
        "agentVersion": preview["agentVersion"],
        "policyVersion": preview["policyVersion"],
        "maximumChargeMicros": max_charge,
        "effectiveTools": sorted,
        "modelRoutes": routes,
        "plan": plan.as_ref().map(|(id, v, _)| json!([id, v])),
        "pins": pins_json(pins),
    });
    let digest = sha256(&format!("aicos session turn effect v1\n{canonical}"));
    let pin_views = pin_states(&mut ctx.tx, &s.project, pins).await?;
    let agent_name: String = a.try_get("name")?;
    let json = json!({
        "action": "run",
        "description": RUN_DESCRIPTION,
        "scope": {
            "companyId": s.company,
            "projectId": s.project,
            "taskId": cmd.task,
            "taskTitle": task_title,
            "agentId": cmd.agent,
            "agentName": agent_name,
        },
        "maximumChargeMicros": max_charge,
        "effectiveTools": tools,
        "toolRevision": revision,
        "modelRoutes": routes,
        "plan": plan.as_ref().map(|(id, v, title)| json!({"planDraftId":id,"version":v,"title":title})),
    });
    Ok(Effect {
        json,
        digest,
        refusal,
        tools,
        max_charge,
        plan: plan.map(|(id, v, _)| (id, v)),
        pins: pin_views,
    })
}

fn refusal_json(p: &Problem) -> Value {
    let (status, code, detail) = p.description();
    json!({"status":status.as_u16(),"code":code,"detail":detail})
}

/// `POST /v1/cowork-sessions/{session_id}/turns/preview` (run.start): `{command, pins?}`. The
/// scope, effect, maximum charge, effective tools and pins as they stand now, whether it can
/// start (and why not), and the digest a confirmation must carry. Nothing is written.
pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    req: Request,
) -> Response {
    review(&app, &session, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn review(app: &App, session: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let sid = uuid_param("sessionId", session)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let cmd = command(obj.get("command"), &mut errors);
    let pins = pins(obj.get("pins"), &mut errors);
    input::check_keys(obj, &["command", "pins"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let cmd = cmd.ok_or(Problem::Internal)?;
    let s = records::session(&mut ctx.tx, &sid, false).await?;
    if role(&mut ctx.tx, &ctx.tenant, &sid).await?.is_none() {
        return Err(Problem::Missing);
    }
    let effect = evaluate(app, &mut ctx, &s, &sid, &cmd, &pins).await?;
    ctx.tx.commit().await?;
    let pins_ok = effect.pins.iter().all(|p| p["state"] == "qualified");
    Ok(Entity(json!({
        "sessionId": sid,
        "sessionRevision": s.revision,
        "startable": effect.refusal.is_none() && pins_ok,
        "refusal": effect.refusal.as_ref().map(refusal_json),
        "effect": effect.json,
        "pins": effect.pins,
        "effectDigest": effect.digest,
    }))
    .into_response())
}

/// `POST /v1/cowork-sessions/{session_id}/turns` (run.start):
/// `{clientSendId, expectedRevision, body, command, pins?, effectDigest}`.
///
/// - The same `clientSendId` from the same person with the same body, command, pins and reviewed
///   effect returns the original turn (200, `replayed: true`) and dispatches nothing new.
/// - The same `clientSendId` with anything else is refused (422); nothing is written.
/// - `expectedRevision` other than the session's message revision is refused (412).
/// - An effect that changed since its review (`effectDigest`) is refused (412,
///   `session_turn_preview_stale`); a pin that is no longer qualified (409,
///   `session_turn_pin_unavailable`); a start the readiness assessment refuses keeps its code.
/// - Otherwise the message, the run (with its dispatch intent) and the turn are committed
///   together (201), then the run is handed to the execution service.
pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    req: Request,
) -> Response {
    confirm(&app, &id, &session, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn confirm(
    app: &App,
    id: &RequestId,
    session: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let sid = uuid_param("sessionId", session)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let client = records::uuid_field(obj, "clientSendId", &mut errors);
    let expected = records::revision_field(obj, "expectedRevision", &mut errors);
    let body = records::body_text(obj, 1, &mut errors);
    let cmd = command(obj.get("command"), &mut errors);
    let pins = pins(obj.get("pins"), &mut errors);
    let reviewed = match obj.get("effectDigest") {
        Some(Value::String(d)) if input::content_digest(d) => Some(d.clone()),
        other => {
            errors.push(issue(
                "effectDigest",
                &format!(
                    "Invalid input: expected a sha256: digest, received {}",
                    type_name(other)
                ),
            ));
            None
        }
    };
    input::check_keys(
        obj,
        &[
            "clientSendId",
            "expectedRevision",
            "body",
            "command",
            "pins",
            "effectDigest",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (Some(client), Some(expected), Some(body), Some(cmd), Some(reviewed)) =
        (client, expected, body, cmd, reviewed)
    else {
        return Err(Problem::Internal);
    };
    let send = ReviewedSend {
        client,
        expected,
        body: body.to_owned(),
        cmd,
        pins,
        reviewed,
    };
    let done = commit(app, &mut ctx, id, &sid, &send).await?;
    ctx.tx.commit().await?;
    handoff(app, &ctx.tenant, &ctx.user, id, &done.run).await?;
    Ok(match done.sequence {
        None => Entity(done.dto).into_response(),
        Some(sequence) => (
            StatusCode::CREATED,
            [(axum::http::header::ETAG, format!("\"{sequence}\""))],
            Entity(done.dto),
        )
            .into_response(),
    })
}

/// A reviewed executable send (14c). Cowork 14d submits a queued executable draft through the
/// same path, with the draft's stable client send ID.
pub(in crate::resources::sessions) struct ReviewedSend {
    pub client: String,
    pub expected: i32,
    pub body: String,
    pub cmd: Command,
    pub pins: Vec<Pin>,
    pub reviewed: String,
}

/// A recorded turn: `{turn, message, session, replayed}`, its run, and the new message sequence
/// (`None` for a replay). The caller commits, then hands the run off.
pub(in crate::resources::sessions) struct Committed {
    pub dto: Value,
    pub run: String,
    pub sequence: Option<i32>,
}

/// Records one reviewed send in the caller's transaction (not committed): the replay of the same
/// client send ID, or the message, the run (with its dispatch intent) and the turn.
pub(in crate::resources::sessions) async fn commit(
    app: &App,
    ctx: &mut TenantScope,
    id: &RequestId,
    sid: &str,
    send: &ReviewedSend,
) -> Result<Committed, Problem> {
    let ReviewedSend {
        client,
        expected,
        body,
        cmd,
        pins,
        reviewed,
    } = send;
    let (expected, body) = (*expected, body.as_str());
    app.work_key.as_deref().ok_or_else(|| {
        Problem::NotReadyDetail(
            "The worker envelope signing key is not configured on this deployment.".into(),
        )
    })?;
    let sid = sid.to_owned();
    let s = records::session(&mut ctx.tx, &sid, true).await?;
    if role(&mut ctx.tx, &ctx.tenant, &sid).await?.is_none() {
        return Err(Problem::Missing);
    }
    let request = sha256(&format!(
        "aicos session turn request v1\n{}",
        json!({"actor":ctx.user,"body":body,"command":{"name":"run","taskId":cmd.task,
               "agentId":cmd.agent,"planDraftId":cmd.plan},"pins":pins_json(pins),
               "effectDigest":reviewed})
    ));
    let prior: Option<(String, String, String)> = sqlx::query_as(
        "SELECT id::text,request_digest,run_id::text FROM cowork_session_turns
          WHERE session_id=$1::text::uuid AND actor_id=$2::text::uuid
            AND client_send_id=$3::text::uuid",
    )
    .bind(&sid)
    .bind(&ctx.user)
    .bind(client)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((turn_id, stored, run)) = prior {
        if stored != request {
            return Err(Problem::Refused(
                StatusCode::UNPROCESSABLE_ENTITY,
                "idempotency_key_reuse",
                "This send ID was already used for a different message, command or reviewed effect. Nothing ran; the original turn stands.".into(),
            ));
        }
        let dto = created(ctx, &sid, &turn_id, true).await?;
        // A lost hand-off is retried by the caller; a run already handed over is skipped.
        return Ok(Committed {
            dto,
            run,
            sequence: None,
        });
    }
    if expected != s.revision {
        return Err(Problem::PreconditionFailed(
            "This session has new messages since you reviewed the turn. Nothing ran: read them, then send again.",
            Some(s.revision),
        ));
    }
    let effect = evaluate(app, ctx, &s, &sid, cmd, pins).await?;
    if &effect.digest != reviewed {
        return Err(Problem::Refused(
            StatusCode::PRECONDITION_FAILED,
            "session_turn_preview_stale",
            "What this command would do changed since you reviewed it (its task, employee, tools, charge, plan or pins). Nothing ran: review it again.".into(),
        ));
    }
    if effect.pins.iter().any(|p| p["state"] != "qualified") {
        return Err(Problem::Refused(
            StatusCode::CONFLICT,
            "session_turn_pin_unavailable",
            "A pinned file is no longer available to this project. Nothing ran: remove it or pin another file.".into(),
        ));
    }
    if let Some(p) = effect.refusal {
        return Err(p);
    }
    let dto = tasks::start_plan_task(
        app,
        ctx,
        id,
        &cmd.task,
        &json!({"agentId": cmd.agent}),
        None,
    )
    .await?;
    let run = dto["id"].as_str().ok_or(Problem::Internal)?.to_owned();
    let mut refs = vec![
        ("task".to_owned(), cmd.task.clone()),
        ("run".to_owned(), run.clone()),
    ];
    if let Some((plan, _)) = &effect.plan {
        refs.push(("planDraft".to_owned(), plan.clone()));
    }
    let sequence = s.revision + 1;
    let digest = sha256(&records::canonical(body, &refs));
    let mid: String = sqlx::query_scalar(
        "INSERT INTO cowork_session_messages
           (tenant_id,session_id,sequence,author_id,client_message_id,body,content_digest)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5::text::uuid,$6,$7)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&sid)
    .bind(sequence)
    .bind(&ctx.user)
    .bind(client)
    .bind(body)
    .bind(&digest)
    .fetch_one(&mut *ctx.tx)
    .await
    .map_err(|e| {
        if records::unique_violation(&e) {
            Problem::Refused(
                StatusCode::UNPROCESSABLE_ENTITY,
                "idempotency_key_reuse",
                "This send ID was already used for a message in this session. Nothing ran.".into(),
            )
        } else {
            e.into()
        }
    })?;
    for (position, (kind, ref_id)) in refs.iter().enumerate() {
        sqlx::query(
            "INSERT INTO cowork_session_references (tenant_id,session_id,message_id,position,kind,ref_id)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::uuid)",
        )
        .bind(&ctx.tenant)
        .bind(&sid)
        .bind(&mid)
        .bind(position as i16)
        .bind(kind)
        .bind(ref_id)
        .execute(&mut *ctx.tx)
        .await?;
    }
    sqlx::query(
        "UPDATE cowork_sessions SET revision=$2,last_used_at=clock_timestamp() WHERE id=$1::text::uuid",
    )
    .bind(&sid)
    .bind(sequence)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "DELETE FROM cowork_session_drafts WHERE session_id=$1::text::uuid
           AND user_id=$2::text::uuid AND client_message_id=$3::text::uuid",
    )
    .bind(&sid)
    .bind(&ctx.user)
    .bind(client)
    .execute(&mut *ctx.tx)
    .await?;
    let turn_id: String = sqlx::query_scalar(
        "INSERT INTO cowork_session_turns
           (tenant_id,company_id,project_id,session_id,message_id,actor_id,client_send_id,
            request_digest,effect_digest,command,task_id,agent_id,run_id,plan_draft_id,
            plan_version,pins,max_charge_micros,effective_tools,tool_revision)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,
                 $6::text::uuid,$7::text::uuid,$8,$9,'run',$10::text::uuid,$11::text::uuid,
                 $12::text::uuid,$13::text::uuid,$14,$15::text::jsonb,$16,$17,$18)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&s.company)
    .bind(&s.project)
    .bind(&sid)
    .bind(&mid)
    .bind(&ctx.user)
    .bind(client)
    .bind(&request)
    .bind(&effect.digest)
    .bind(&cmd.task)
    .bind(&cmd.agent)
    .bind(&run)
    .bind(effect.plan.as_ref().map(|p| p.0.as_str()))
    .bind(effect.plan.as_ref().map(|p| p.1))
    .bind(pins_json(pins).to_string())
    .bind(effect.max_charge)
    .bind(&effect.tools)
    .bind(tool_revision(&effect.tools))
    .fetch_one(&mut *ctx.tx)
    .await?;
    sync(&mut ctx.tx, &ctx.tenant, &turn_id).await?;
    let dto = created(ctx, &sid, &turn_id, false).await?;
    Ok(Committed {
        dto,
        run,
        sequence: Some(sequence),
    })
}

/// `{turn, message, session, replayed}` of a recorded turn.
async fn created(
    ctx: &mut TenantScope,
    sid: &str,
    turn_id: &str,
    replayed: bool,
) -> Result<Value, Problem> {
    let t = turn(&mut ctx.tx, sid, turn_id).await?;
    let mut tj = t.json;
    tj["pins"] = Value::Array(pin_states(&mut ctx.tx, &t.project, &t.pins).await?);
    let mid = tj["messageId"]
        .as_str()
        .ok_or(Problem::Internal)?
        .to_owned();
    let message = records::message_json(&mut ctx.tx, &mid).await?;
    let session = records::session_json(&mut ctx.tx, sid).await?;
    Ok(json!({"turn":tj,"message":message,"session":session,"replayed":replayed}))
}

/// Hands a committed run to the execution service (as a direct start does). The dispatch intent
/// is durable: when this hand-off is lost, the dispatch reconciler delivers it.
pub(in crate::resources::sessions) async fn handoff(
    app: &App,
    tenant: &str,
    user: &str,
    id: &RequestId,
    run: &str,
) -> Result<(), Problem> {
    let key = app.work_key.as_deref().ok_or(Problem::Internal)?;
    dispatch::Dispatcher {
        db: &app.db,
        execution: &app.execution,
        signing_key: key.as_bytes(),
    }
    .deliver(
        &Change {
            tenant,
            user,
            id,
            key: run,
            kind: "agent_run",
            version: 1,
        },
        None,
    )
    .await?;
    Ok(())
}
