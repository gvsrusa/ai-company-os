//! Reconciler observations and owner decisions for fenced runs with an unknown outcome.
use super::*;
use crate::tenants::{issue, type_name};
use axum::{
    Router,
    extract::Request,
    routing::{get, post},
};
use chrono::{DateTime, Utc};
const CHECK: &str = concat!(
    include_str!("outcomes/check.sql"),
    include_str!("outcomes/decision.sql"),
    ")::text FROM run_outcome_checks c JOIN agent_runs r ON r.id=c.run_id LEFT JOIN run_abandonments a ON a.run_id=r.id WHERE c.run_id=$1::text::uuid"
);
const REVIEW: &str = concat!(
    include_str!("outcomes/review.sql"),
    include_str!("outcomes/decision.sql"),
    ")::text FROM facts f LEFT JOIN run_abandonments a ON a.run_id=f.id"
);
const STALE: Problem = Problem::PreconditionFailed(
    "The platform checked the run again since you reviewed it; review it and confirm again.",
    None,
);

pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/agent-runs/{run_id}/outcome-check", get(check))
        .route("/v1/agent-runs/{run_id}/abandonment", get(review))
        .route("/v1/agent-runs/{run_id}/abandon", post(abandon))
}
async fn read(
    app: &App,
    headers: &HeaderMap,
    key: &str,
    sql: &'static str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "run.read").await?;
    let key = uuid_param("runId", key)?;
    let doc: String = sqlx::query_scalar(sql)
        .bind(key)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    ctx.tx.commit().await?;
    Ok(Entity(serde_json::from_str(&doc).map_err(|_| Problem::Internal)?).into_response())
}
async fn check(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key, CHECK)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn review(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key, REVIEW)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

fn fields(req: &Request) -> Result<(&str, i64, &str), Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let run = integration_input::string("runId", obj.get("runId"), &mut errors);
    if run.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue("runId", "Invalid UUID"));
    }
    let revision = obj.get("checkRevision");
    match revision.and_then(Value::as_f64) {
        None => errors.push(issue(
            "checkRevision",
            &format!(
                "Invalid input: expected number, received {}",
                type_name(revision)
            ),
        )),
        Some(n) if n.fract() != 0.0 => errors.push(issue(
            "checkRevision",
            "Invalid input: expected int, received number",
        )),
        Some(n) => {
            if n.abs() > 9_007_199_254_740_991.0 {
                errors.push(issue(
                    "checkRevision",
                    if n < 0.0 {
                        "Too small: expected int to be >=-9007199254740991"
                    } else {
                        "Too big: expected int to be <=9007199254740991"
                    },
                ))
            }
            if n <= 0.0 {
                errors.push(issue(
                    "checkRevision",
                    "Too small: expected number to be >0",
                ))
            }
        }
    }
    let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
    input::check_keys(obj, &["runId", "checkRevision", "reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok((
        run.ok_or(Problem::Internal)?,
        revision.and_then(Value::as_f64).ok_or(Problem::Internal)? as i64,
        reason.ok_or(Problem::Internal)?,
    ))
}

async fn abandon(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    close(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
fn prefix(s: &str, n: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(n).collect::<Vec<_>>())
}
fn usd(micros: i64) -> String {
    let mut s = format!("${}.{:06}", micros / 1_000_000, micros % 1_000_000);
    for _ in 0..4 {
        if s.ends_with('0') {
            s.pop();
        } else {
            break;
        }
    }
    s
}
async fn close(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.abandon").await?;
    let key = uuid_param("runId", key)?;
    let (confirmed, revision, reason) = fields(&req)?;
    if confirmed != key {
        return Err(Problem::PreconditionFailed(
            "The confirmation was given for another run; review this run and confirm again.",
            None,
        ));
    }
    sqlx::query("SELECT 1 FROM agent_runs WHERE id=$1::text::uuid")
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    sqlx::query("SELECT run_effect_lock($1::text::uuid)")
        .bind(&key)
        .execute(&mut *ctx.tx)
        .await?;
    let run=sqlx::query("SELECT id,state,company_id::text,task_id::text,cancel_requested_at,worker_pool_id IS NOT NULL AS pooled,usage::text FROM agent_runs WHERE id=$1::text::uuid FOR NO KEY UPDATE").bind(&key).fetch_one(&mut *ctx.tx).await?;
    let state: &str = run.try_get("state")?;
    if !matches!(state, "queued" | "running") {
        return Err(Problem::LifecycleConflict(format!(
            "The run already ended ({state})."
        )));
    }
    let cancel_at=run.try_get::<Option<DateTime<Utc>>,_>("cancel_requested_at")?.ok_or(Problem::ReviewConflict("run_cancellation_required","Cancel the run first: closing it needs its cancellation committed, so nothing new can start."))?;
    let check=sqlx::query("SELECT state,workflow_status,last_checked_at,revision FROM run_outcome_checks WHERE run_id=$1::text::uuid").bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::ReviewConflict("run_outcome_not_unknown","The platform has not checked this run’s workflow yet; only a run whose outcome cannot be known is closed this way."))?;
    let observation: &str = check.try_get("state")?;
    let status = check
        .try_get::<Option<&str>, _>("workflow_status")?
        .unwrap_or("");
    let explanation = match (observation, status) {
        ("unknown", "NOT_FOUND") => "the execution service has no history of its workflow",
        ("unknown", "UNREACHABLE") => "the execution service could not be reached",
        _ => {
            return Err(Problem::OutcomeKnown(format!(
                "The run's outcome is not unknown ({observation}); only a run whose outcome cannot be known is closed this way."
            )));
        }
    };
    if i64::from(check.try_get::<i32, _>("revision")?) != revision {
        return Err(STALE);
    }
    let spend=sqlx::query("SELECT count(*) AS calls,coalesce(sum(reserved_micros),0)::bigint AS micros FROM model_spend_reservations WHERE agent_run_id=$1::text::uuid AND state IN ('held','ambiguous') AND reserved_micros>0").bind(&key).fetch_one(&mut *ctx.tx).await?;
    let calls: i64 = spend.try_get("calls")?;
    let micros: i64 = spend.try_get("micros")?;
    let mut failure = format!(
        "Closed by an owner while its outcome was unknown: {explanation}. Reason given: {reason} Whether work sent before the cancellation finished is not known, and nothing was undone."
    );
    if calls > 0 {
        let suffix = if calls == 1 { " was" } else { "s were" };
        failure.push_str(&format!(" {calls} model call{suffix} never settled and may have been sent; {} stays held until reconciled.",usd(micros)));
    }
    failure.push_str(" Retry the task to start a new run.");
    let ended=sqlx::query("UPDATE agent_runs SET state='failed',outcome='failed',failure_reason=$2,ended_at=clock_timestamp() WHERE id=$1::text::uuid AND state IN ('queued','running')").bind(&key).bind(prefix(&failure,2000)).execute(&mut *ctx.tx).await?;
    if ended.rows_affected() != 1 {
        return Err(Problem::ResourceConflict("The run already ended."));
    }
    let company: &str = run.try_get("company_id")?;
    let task: &str = run.try_get("task_id")?;
    sqlx::query("INSERT INTO run_abandonments(tenant_id,company_id,task_id,run_id,decided_by,reason,check_revision,workflow_status,last_checked_at,cancel_requested_at,unsettled_calls,unsettled_micros)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,$7,$8,$9,$10,$11,$12)")
        .bind(&ctx.tenant).bind(company).bind(task).bind(&key).bind(&ctx.user).bind(reason).bind(revision as i32).bind(status).bind(check.try_get::<Option<DateTime<Utc>>,_>("last_checked_at")?).bind(cancel_at).bind(calls as i32).bind(micros).execute(&mut *ctx.tx).await?;
    if sqlx::query("UPDATE run_outcome_checks SET state='abandoned',next_check_at=clock_timestamp() WHERE run_id=$1::text::uuid AND state='unknown' AND revision=$2").bind(&key).bind(revision as i32).execute(&mut *ctx.tx).await?.rows_affected()!=1{return Err(STALE)}
    sqlx::query("SELECT * FROM auth.model_spend_close_abandoned_run($1::text::uuid,'the run was closed by an owner with an unknown outcome; this call may have been sent')").bind(&key).execute(&mut *ctx.tx).await?;
    if run.try_get::<bool, _>("pooled")? {
        sqlx::query("UPDATE pool_jobs SET status='cancelled',lease_expires_at=null,finished_at=clock_timestamp() WHERE run_id=$1::text::uuid AND status IN ('queued','leased')").bind(&key).execute(&mut *ctx.tx).await?;
    }
    let usage: Value =
        serde_json::from_str(run.try_get("usage")?).map_err(|_| Problem::Internal)?;
    let payload = json!({"outcome":"failed","reason":prefix(&failure,500),"abandoned":true,"decidedBy":ctx.user,"workflowStatus":status,"usage":usage,"unsettledCalls":calls,"unsettledMicros":micros});
    // Reserve a complete model-step sequence window for evidence that arrives after the fence.
    sqlx::query("INSERT INTO run_events(tenant_id,company_id,run_id,seq,type,payload) SELECT $1::text::uuid,$2::text::uuid,$3::text::uuid,coalesce(max(seq),0)+8,'RUN_FAILED',$4::text::jsonb FROM run_events WHERE run_id=$3::text::uuid")
        .bind(&ctx.tenant).bind(company).bind(&key).bind(payload.to_string()).execute(&mut *ctx.tx).await?;
    let moved=sqlx::query("UPDATE tasks t SET state='failed' FROM agent_runs r WHERE r.id=$1::text::uuid AND t.id=r.task_id AND t.state='running'
        AND NOT EXISTS(SELECT 1 FROM agent_runs n WHERE n.task_id=t.id AND (n.created_at,n.id)>(r.created_at,r.id))").bind(&key).execute(&mut *ctx.tx).await?.rows_affected()==1;
    if moved {
        sqlx::query("INSERT INTO task_transitions(tenant_id,company_id,task_id,from_state,to_state,actor_type,actor_id,reason,run_id,correlation_id) VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,'running','failed','human',$4::text::uuid,$5,$6::text::uuid,$7::text::uuid)")
            .bind(&ctx.tenant).bind(company).bind(task).bind(&ctx.user).bind(prefix(&format!("run closed with an unknown outcome: {reason}"),2000)).bind(&key).bind(&id.0).execute(&mut *ctx.tx).await?;
    }
    change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"agent_run",version:1}.record(&mut ctx.tx,"agent_run.abandoned","AgentRunFinished",json!({"outcome":"failed","remoteOutcome":"unknown","workflowStatus":status,"checkRevision":revision,"taskId":task,"taskMoved":moved,"unsettledCalls":calls,"unsettledMicros":micros}),json!({"runId":key,"taskId":task,"outcome":"failed","abandoned":true})).await?;
    let doc: String = sqlx::query_scalar(concat!(
        "SELECT (",
        include_str!("outcomes/decision.sql"),
        ")::text FROM run_abandonments a WHERE a.run_id=$1::text::uuid"
    ))
    .bind(&key)
    .fetch_one(&mut *ctx.tx)
    .await?;
    ctx.tx.commit().await?;
    Ok(Entity(serde_json::from_str(&doc).map_err(|_| Problem::Internal)?).into_response())
}
