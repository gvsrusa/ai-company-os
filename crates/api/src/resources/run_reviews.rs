//! Independent, read-only review of a finished run's published change (ADR-0197).
use super::{
    Tx, change::Change, company_admission, dispatch, input, readiness, scope, tasks, uuid_param,
    valid_dto_uuid,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    idempotency::PostKey,
    tenants::issue,
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new().route("/v1/agent-runs/{run_id}/reviews", get(handle).post(handle))
}

/// The only tools a reviewer is ever offered. Enforced again by the worker (begin_run).
const REVIEW_TOOLS: [&str; 1] = ["task_details"];
const FILE_CHARS: usize = 20_000;
const TOTAL_CHARS: usize = 200_000;

fn reviewer(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let agent = obj.get("agentId").and_then(Value::as_str);
    if !agent.is_some_and(valid_dto_uuid) {
        errors.push(issue("agentId", "Invalid UUID"));
    }
    input::check_keys(obj, &["agentId"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Value::Object(obj.clone()))
}

fn clip(s: &str, max: usize) -> (String, bool) {
    if s.chars().count() <= max {
        (s.to_owned(), false)
    } else {
        (s.chars().take(max).collect(), true)
    }
}

/// Freeze what the reviewer may read: the published commits, the recorded final content of every
/// file the run wrote or deleted, its last test log and the task's criteria.
async fn bundle(
    tx: &mut Tx,
    run: &str,
    task: &PgRowLike,
) -> Result<(Value, String, String), Problem> {
    let pr = sqlx::query("SELECT number, url, base_sha, head_sha FROM pull_requests WHERE run_id=$1::text::uuid ORDER BY created_at DESC LIMIT 1")
        .bind(run).fetch_optional(&mut **tx).await?
        .ok_or_else(|| Problem::CodedConflict("review_unavailable", "This run published no pull request, so there is no pinned change to review; nothing was started.".into(), None))?;
    let (base, head): (String, String) = (pr.try_get("base_sha")?, pr.try_get("head_sha")?);
    let rows = sqlx::query(
        "SELECT DISTINCT ON (e.payload->>'path') e.payload->>'path' AS path, e.payload->>'tool' AS tool,
                e.payload->>'sha256' AS sha256, convert_from(a.bytes, 'UTF8') AS content
           FROM run_events e
           LEFT JOIN artifacts a ON a.id = (e.payload->>'artifactId')::uuid AND a.run_id = e.run_id
          WHERE e.run_id=$1::text::uuid AND e.type='TOOL_SUCCEEDED'
            AND e.payload->>'tool' IN ('workspace_write','workspace_edit','workspace_delete')
            AND e.payload->>'path' IS NOT NULL
          ORDER BY e.payload->>'path', e.seq DESC",
    )
    .bind(run)
    .fetch_all(&mut **tx)
    .await?;
    let mut budget = TOTAL_CHARS;
    let mut files = Vec::with_capacity(rows.len());
    for r in &rows {
        let deleted = r.try_get::<Option<&str>, _>("tool")? == Some("workspace_delete");
        let raw = r
            .try_get::<Option<String>, _>("content")?
            .unwrap_or_default();
        let (content, truncated) = clip(&raw, FILE_CHARS.min(budget));
        budget = budget.saturating_sub(content.chars().count());
        files.push(json!({"path":r.try_get::<&str,_>("path")?,"deleted":deleted,"sha256":r.try_get::<Option<&str>,_>("sha256")?,
            "content":(!deleted).then_some(content),"truncated":truncated}));
    }
    let tests = sqlx::query(
        "SELECT e.payload->>'purpose' AS purpose, (e.payload->>'exitCode')::int AS exit_code,
                convert_from(a.bytes, 'UTF8') AS log
           FROM run_events e LEFT JOIN artifacts a ON a.id = (e.payload->>'artifactId')::uuid AND a.run_id = e.run_id
          WHERE e.run_id=$1::text::uuid AND e.type='SANDBOX_EXECUTED' ORDER BY e.seq DESC LIMIT 1",
    )
    .bind(run)
    .fetch_optional(&mut **tx)
    .await?;
    let tests = match tests {
        Some(t) => {
            let log = t.try_get::<Option<String>, _>("log")?.unwrap_or_default();
            let tail: String = log
                .chars()
                .rev()
                .take(8_000)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect();
            json!({"purpose":t.try_get::<Option<&str>,_>("purpose")?,"exitCode":t.try_get::<Option<i32>,_>("exit_code")?,"logTail":tail})
        }
        None => Value::Null,
    };
    let b = json!({
        "pullRequest":{"number":pr.try_get::<i32,_>("number")?,"url":pr.try_get::<&str,_>("url")?,"baseSha":base,"headSha":head},
        "task":{"title":task.title,"description":task.description,"acceptanceCriteria":task.criteria},
        "files":files,"tests":tests,
    });
    Ok((b, base, head))
}

struct PgRowLike {
    title: String,
    description: String,
    criteria: Value,
}

fn digest(v: &Value) -> String {
    let d = ring::digest::digest(&ring::digest::SHA256, v.to_string().as_bytes());
    format!(
        "sha256:{}",
        d.as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    )
}

/// A review started for a mandate's handoff (ADR-0201): bound to the mandate, limited to the
/// reviewer's reserved share and initiated on behalf of the sponsor.
pub(in crate::resources) struct Child {
    pub mandate: String,
    pub cost_cap: i64,
    pub initiated_by: String,
}

pub(in crate::resources) async fn start_child(
    app: &App,
    ctx: &mut super::TenantScope,
    id: &RequestId,
    reviewed: &str,
    agent: &str,
    mandate: Option<&Child>,
) -> Result<Value, Problem> {
    let r = sqlx::query("SELECT task_id::text, company_id::text, agent_id::text, state, outcome, review_of_run_id IS NOT NULL AS is_review
        FROM agent_runs WHERE id=$1::text::uuid FOR SHARE")
        .bind(reviewed).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    if r.try_get::<bool, _>("is_review")? {
        return Err(Problem::CodedConflict(
            "review_unavailable",
            "A review cannot itself be reviewed; nothing was started.".into(),
            None,
        ));
    }
    if r.try_get::<&str, _>("state")? != "succeeded" {
        return Err(Problem::CodedConflict("review_unavailable", "Only a run that finished with a published change can be reviewed; nothing was started.".into(), None));
    }
    let task: String = r.try_get("task_id")?;
    let company: String = r.try_get("company_id")?;
    if r.try_get::<&str, _>("agent_id")? == agent {
        return Err(Problem::CodedConflict("reviewer_not_independent", "The reviewer must be a different AI employee from the one that made the change; nothing was started.".into(), None));
    }
    company_admission::require_open(&mut ctx.tx, &company).await?;
    let t = readiness::task_row(&mut ctx.tx, &task, false).await?;
    let a = readiness::employee(&mut ctx.tx, &company, agent, true)
        .await?
        .ok_or(Problem::MissingDetail(
            "The agent was not found in this company.",
        ))?;
    let assessed = readiness::assess(ctx, &task, &t, agent, &a, app.pools.enabled).await?;
    let mut preview = assessed.preview;
    if let Some(m) = mandate {
        let cap = preview["limits"]["maxCostMicros"]
            .as_i64()
            .unwrap_or(i64::MAX)
            .min(m.cost_cap);
        preview["limits"]["maxCostMicros"] = json!(cap);
    }
    if let Some(reason) = preview["reasons"].as_array().into_iter().flatten().find(|v| {
        v["blocking"] == true
            // The reviewed task is in review and the reviewer never touches the repository.
            && !v["code"].as_str().is_some_and(|c| matches!(c, "task_not_ready" | "dependency_open") || c.starts_with("repository_"))
    }) {
        return Err(Problem::CodedConflict("review_unavailable", format!("{} Nothing was started.", reason["message"].as_str().unwrap_or("The reviewer cannot run.")), None));
    }
    let tools: Vec<String> = preview["effectiveTools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|t| REVIEW_TOOLS.contains(t))
        .map(str::to_owned)
        .collect();
    let routes: Vec<String> = if preview["routing"] == "ordered" {
        a.try_get("model_routes")?
    } else {
        serde_json::from_value(preview["modelRoutes"].clone()).map_err(|_| Problem::Internal)?
    };
    let route = routes.first().ok_or(Problem::Internal)?.clone();
    let (provider, model) = route.split_once(':').unwrap_or((route.as_str(), ""));
    let (title, description, criteria): (String, String, String) = sqlx::query_as(
        "SELECT title, description, acceptance_criteria::text FROM tasks WHERE id=$1::text::uuid",
    )
    .bind(&task)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let info = PgRowLike {
        title,
        description,
        criteria: serde_json::from_str(&criteria).map_err(|_| Problem::Internal)?,
    };
    let (b, base, head) = bundle(&mut ctx.tx, reviewed, &info).await?;
    let d = digest(&b);
    let key = uuid::Uuid::new_v4().to_string();
    let authz = json!({"policyVersion":preview["policyVersion"],"tools":tools,"connectionIds":[],"grantIds":[],"reviewOf":reviewed});
    sqlx::query("INSERT INTO agent_runs (
            id, tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest,
            agent_name_snapshot, role_title_snapshot, instructions_snapshot, brief_snapshot,
            model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, model_routes,
            routing, authz_ctx, worker_pool_id, initiated_by, correlation_id, execution_route, review_of_run_id, mandate_id)
        SELECT $1::text::uuid,t.tenant_id,t.company_id,t.project_id,t.id,a.id,a.version,a.instructions_digest,
               a.name,a.role_title,a.instructions,agent_run_brief(t.id),$4,$5,'pending','agent-run-'||$1,
               $6::text::jsonb,$7::text[],$8::text[],$9,$10::text::jsonb,a.worker_pool_id,$11::text::uuid,
               $12::text::uuid,'ledger',$13::text::uuid,$14::text::uuid
          FROM tasks t JOIN agents a ON a.company_id=t.company_id AND a.id=$3::text::uuid WHERE t.id=$2::text::uuid")
        .bind(&key).bind(&task).bind(agent).bind(provider).bind(model).bind(preview["limits"].to_string())
        .bind(&tools).bind(&routes).bind(preview["routing"].as_str().ok_or(Problem::Internal)?).bind(authz.to_string())
        .bind(mandate.map_or(ctx.user.as_str(), |m| m.initiated_by.as_str())).bind(&id.0).bind(reviewed).bind(mandate.map(|m| m.mandate.as_str()))
        .execute(&mut *ctx.tx).await
        .map_err(|e| match e.as_database_error() {
            Some(d) if d.is_unique_violation() => Problem::CodedConflict("review_in_progress", "A review of this run is already in progress; nothing was started.".into(), None),
            _ => e.into(),
        })?;
    sqlx::query("INSERT INTO run_review_bundles (tenant_id,company_id,run_id,reviewed_run_id,base_sha,head_sha,bundle,digest,created_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7::text::jsonb,$8,$9::text::uuid)")
        .bind(&ctx.tenant).bind(&company).bind(&key).bind(reviewed).bind(&base).bind(&head).bind(b.to_string()).bind(&d).bind(&ctx.user)
        .execute(&mut *ctx.tx).await?;
    let c = Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "agent_run",
        version: 1,
    };
    let event = json!({"tools":tools,"modelRoutes":routes,"routing":preview["routing"],"authz":authz,"workerPoolId":a.try_get::<Option<&str>,_>("worker_pool_id")?,
        "initiatedBy":ctx.user,"reviewOf":{"runId":reviewed,"baseSha":base,"headSha":head,"bundleDigest":d},"correlationId":id.0,"limits":preview["limits"]});
    sqlx::query("INSERT INTO run_events(tenant_id,company_id,run_id,seq,type,payload) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,0,'RUN_QUEUED',$4::text::jsonb)")
        .bind(&ctx.tenant).bind(&company).bind(&key).bind(event.to_string()).execute(&mut *ctx.tx).await?;
    sqlx::query("INSERT INTO run_dispatches(tenant_id,company_id,task_id,run_id,workflow_id,cause,execution_route,created_by)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,'agent-run-'||$4,$6::text::jsonb,'ledger',$5::text::uuid)")
        .bind(&ctx.tenant).bind(&company).bind(&task).bind(&key).bind(&ctx.user).bind(json!({"reviewOf":reviewed}).to_string())
        .execute(&mut *ctx.tx).await?;
    // A handoff review is started by the tenant's service principal (ADR-0201).
    let actor = if ctx.role == "service" {
        "service"
    } else {
        "human"
    };
    c.record_as(
        &mut ctx.tx,
        actor,
        "agent_run.review_queued",
        "AgentRunQueued",
        json!({"reviewOf":reviewed,"headSha":head,"bundleDigest":d,"agentId":agent,"taskId":task}),
        json!({"runId":key,"taskId":task,"agentId":agent,"reviewOf":reviewed}),
    )
    .await?;
    tasks::run_view(&mut ctx.tx, &key).await
}

async fn list(tx: &mut Tx, reviewed: &str) -> Result<Value, Problem> {
    sqlx::query("SELECT 1 FROM agent_runs WHERE id=$1::text::uuid")
        .bind(reviewed)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    let current: Option<String> = sqlx::query_scalar("SELECT head_sha FROM pull_requests WHERE run_id=$1::text::uuid ORDER BY created_at DESC LIMIT 1")
        .bind(reviewed).fetch_optional(&mut **tx).await?;
    let rows = sqlx::query(r#"SELECT b.run_id::text, b.base_sha, b.head_sha, b.digest, r.state, r.outcome, r.agent_name_snapshot, r.agent_id::text,
            to_char(b.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS requested_at
          FROM run_review_bundles b JOIN agent_runs r ON r.id=b.run_id
         WHERE b.reviewed_run_id=$1::text::uuid ORDER BY b.created_at DESC LIMIT 20"#)
        .bind(reviewed).fetch_all(&mut **tx).await?;
    let mut items = Vec::with_capacity(rows.len());
    for r in &rows {
        let run: &str = r.try_get("run_id")?;
        let findings = sqlx::query("SELECT ordinal, severity, path, line, criterion, message FROM run_review_findings WHERE run_id=$1::text::uuid ORDER BY ordinal")
            .bind(run).fetch_all(&mut **tx).await?
            .iter().map(|f| Ok(json!({"severity":f.try_get::<&str,_>("severity")?,"path":f.try_get::<Option<&str>,_>("path")?,
                "line":f.try_get::<Option<i32>,_>("line")?,"criterion":f.try_get::<Option<&str>,_>("criterion")?,"message":f.try_get::<&str,_>("message")?})))
            .collect::<Result<Vec<_>, Problem>>()?;
        let head: &str = r.try_get("head_sha")?;
        items.push(json!({"runId":run,"agentId":r.try_get::<&str,_>("agent_id")?,"agentName":r.try_get::<&str,_>("agent_name_snapshot")?,
            "state":r.try_get::<&str,_>("state")?,"outcome":r.try_get::<Option<&str>,_>("outcome")?,
            "baseSha":r.try_get::<&str,_>("base_sha")?,"headSha":head,"bundleDigest":r.try_get::<&str,_>("digest")?,
            "requestedAt":r.try_get::<&str,_>("requested_at")?,
            "current": current.as_deref() == Some(head),
            "findings":findings}));
    }
    Ok(json!({"reviewedRunId":reviewed,"currentHeadSha":current,"items":items}))
}

async fn reviews(app: &App, id: &RequestId, run: &str, req: Request) -> Result<Response, Problem> {
    if req.method() == Method::GET {
        let mut ctx = scope(app, req.headers(), None, "run.read").await?;
        let run = uuid_param("runId", run)?;
        let body = list(&mut ctx.tx, &run).await?;
        ctx.tx.commit().await?;
        return Ok(Entity(body).into_response());
    }
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let run = uuid_param("runId", run)?;
    let data = reviewer(&req)?;
    let key = app.work_key.as_deref().ok_or_else(|| {
        Problem::NotReadyDetail(
            "The worker envelope signing key is not configured on this deployment.".into(),
        )
    })?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    let (status, dto) = if let Some(stored) = idem.replay(&mut ctx.tx).await? {
        stored
    } else {
        let dto = {
            let agent = data["agentId"].as_str().ok_or(Problem::Internal)?;
            start_child(app, &mut ctx, id, &run, agent, None).await?
        };
        idem.store_status(&mut ctx.tx, StatusCode::ACCEPTED, &dto)
            .await?;
        (StatusCode::ACCEPTED, dto)
    };
    ctx.tx.commit().await?;
    let child = dto["id"].as_str().ok_or(Problem::Internal)?;
    dispatch::Dispatcher {
        db: &app.db,
        execution: &app.execution,
        signing_key: key.as_bytes(),
    }
    .deliver(
        &Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: child,
            kind: "agent_run",
            version: 1,
        },
        None,
    )
    .await?;
    Ok((status, Entity(dto)).into_response())
}

async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    req: Request,
) -> Response {
    reviews(&app, &id, &run, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
