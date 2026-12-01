//! Lease overdue runs, observe Temporal outside a transaction, then settle under the lease.
use super::*;
use aicos_temporal::ExecutionService;
use chrono::SecondsFormat;
use sqlx::PgPool;

#[derive(Default, Serialize)]
pub(crate) struct Pass {
    claimed: usize,
    recovered: usize,
    running: usize,
    unknown: usize,
    skipped: usize,
}
enum Observation {
    Watching(&'static str),
    Unknown(&'static str, String),
    Ended(&'static str, Option<std::time::SystemTime>),
}
enum Verdict {
    Recovered,
    Running,
    Unknown,
    Skipped,
}

async fn observe(execution: &ExecutionService, workflow: &str) -> Observation {
    match execution.describe_workflow(workflow).await {
        Ok(None) => Observation::Unknown("NOT_FOUND","The execution service has no history of this workflow (its retention may have expired), so whether the run finished is unknown.".into()),
        Err(e) => Observation::Unknown("UNREACHABLE",format!("The execution service could not be asked: {}",prefix(&e.to_string(),400))),
        Ok(Some((status @ ("COMPLETED"|"FAILED"|"CANCELLED"|"TERMINATED"|"TIMED_OUT"),at))) => Observation::Ended(status,at),
        Ok(Some((status,_))) => Observation::Watching(status),
    }
}

async fn note(
    tx: &mut Tx,
    run: &str,
    state: &str,
    status: Option<&str>,
    detail: Option<&str>,
    next: i32,
) -> Result<Option<String>, Problem> {
    let episode:Option<String> = sqlx::query_scalar("UPDATE run_outcome_checks SET state=$2,workflow_status=$3,detail=$4,last_checked_at=now(),
        first_checked_at=coalesce(first_checked_at,now()),checks=checks+1,next_check_at=now()+make_interval(secs=>$5::integer),
        recovered_at=CASE WHEN $2='recovered' THEN now() END
        WHERE run_id=$1::text::uuid
        RETURNING CASE WHEN state='unknown' AND unknown_streak=2 THEN unknown_episode::text END")
        .bind(run).bind(state).bind(status).bind(detail).bind(next).fetch_one(&mut **tx).await?;
    Ok(episode)
}

async fn recover(
    ctx: &mut TenantScope,
    key: &str,
    row: &PgRow,
    status: &str,
    closed: Option<std::time::SystemTime>,
    id: &RequestId,
) -> Result<(), Problem> {
    let cancelled = status == "CANCELLED" && row.try_get::<bool, _>("cancel_requested")?;
    let outcome = if cancelled { "cancelled" } else { "failed" };
    let at = closed
        .map(|t| {
            format!(
                " at {}",
                DateTime::<Utc>::from(t).to_rfc3339_opts(SecondsFormat::Millis, true)
            )
        })
        .unwrap_or_default();
    let description = match status {
        "TERMINATED" => "was terminated by the execution service",
        "TIMED_OUT" => "reached its execution time limit",
        "FAILED" => "failed in the execution service",
        "CANCELLED" => "was cancelled in the execution service",
        "COMPLETED" => "completed",
        _ => return Err(Problem::Internal),
    };
    let mut reason = if cancelled {
        format!(
            "The run was cancelled: its workflow was cancelled{at} before it recorded the cancellation."
        )
    } else {
        format!(
            "The run's workflow {description}{at} before the run recorded an outcome. Its events, artifacts and known usage are kept; retry the task to start a new run."
        )
    };
    let company: &str = row.try_get("company")?;
    let task: &str = row.try_get("task")?;
    // The caller locked this run while still live. Worker finalization and owner closure
    // use the same row, so only one writer can emit the terminal event.
    sqlx::query(
        "UPDATE agent_runs SET state=$2,outcome=$2,failure_reason=$3,ended_at=now()
        WHERE id=$1::text::uuid AND state IN ('queued','running')",
    )
    .bind(key)
    .bind(outcome)
    .bind((!cancelled).then_some(&reason))
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query("SELECT * FROM auth.model_spend_close_abandoned_run($1::text::uuid,'the run ended without its worker; this call may have been sent')")
        .bind(key).execute(&mut *ctx.tx).await?;
    let (calls, micros): (i64, i64) = sqlx::query_as(
        "SELECT count(*),coalesce(sum(reserved_micros),0)::bigint FROM model_spend_reservations
        WHERE agent_run_id=$1::text::uuid AND state='ambiguous' AND reserved_micros>0",
    )
    .bind(key)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if calls > 0 {
        reason.push_str(&format!(" {calls} model call{} never settled and may have been sent; {} stays held until reconciled.",if calls==1 {" was"}else{"s were"},usd(micros)));
        if !cancelled {
            sqlx::query("UPDATE agent_runs SET failure_reason=$2 WHERE id=$1::text::uuid")
                .bind(key)
                .bind(prefix(&reason, 2000))
                .execute(&mut *ctx.tx)
                .await?;
        }
    }
    if row.try_get::<bool, _>("pooled")? {
        sqlx::query("UPDATE pool_jobs SET status='cancelled',lease_expires_at=null,finished_at=now() WHERE run_id=$1::text::uuid AND status IN ('queued','leased')")
            .bind(key).execute(&mut *ctx.tx).await?;
    }
    let usage: Value =
        serde_json::from_str(row.try_get("usage")?).map_err(|_| Problem::Internal)?;
    let payload = json!({"outcome":outcome,"reason":prefix(&reason,500),"recovered":true,"workflowStatus":status,"usage":usage,"unsettledCalls":calls,"unsettledMicros":micros});
    sqlx::query("INSERT INTO run_events(tenant_id,company_id,run_id,seq,type,payload) SELECT $1::text::uuid,$2::text::uuid,$3::text::uuid,coalesce(max(seq),0)+1,$4,$5::text::jsonb FROM run_events WHERE run_id=$3::text::uuid")
        .bind(&ctx.tenant).bind(company).bind(key).bind(if cancelled {"RUN_CANCELLED"}else{"RUN_FAILED"}).bind(payload.to_string()).execute(&mut *ctx.tx).await?;
    let next = if cancelled { "ready" } else { "failed" };
    let moved=sqlx::query("UPDATE tasks t SET state=$2 FROM agent_runs r WHERE r.id=$1::text::uuid AND t.id=r.task_id AND t.state='running'
        AND NOT EXISTS(SELECT 1 FROM agent_runs n WHERE n.task_id=t.id AND (n.created_at,n.id)>(r.created_at,r.id))")
        .bind(key).bind(next).execute(&mut *ctx.tx).await?.rows_affected()==1;
    if moved {
        sqlx::query("INSERT INTO task_transitions(tenant_id,company_id,task_id,from_state,to_state,actor_type,actor_id,reason,run_id,correlation_id)
            VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,'running',$4,'service',$5::text::uuid,$6,$7::text::uuid,$8::text::uuid)")
            .bind(&ctx.tenant).bind(company).bind(task).bind(next).bind(&ctx.user).bind(prefix(&format!("run {outcome}: {reason}"),2000)).bind(key).bind(&id.0).execute(&mut *ctx.tx).await?;
    }
    note(&mut ctx.tx, key, "recovered", Some(status), None, 0).await?;
    change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key,kind:"agent_run",version:1}.record_as(&mut ctx.tx,"service","agent_run.outcome_recovered","AgentRunFinished",
        json!({"outcome":outcome,"workflowStatus":status,"taskId":task,"taskMoved":moved,"unsettledCalls":calls}),
        json!({"runId":key,"taskId":task,"outcome":outcome,"recovered":true})).await?;
    Ok(())
}

async fn one(
    db: &PgPool,
    execution: &ExecutionService,
    tenant: String,
    run: &str,
    claim: &str,
) -> Result<Verdict, Problem> {
    let mut ctx = service_scope(db.begin().await?, tenant.clone()).await?;
    let workflow: Option<String> = sqlx::query_scalar(
        "SELECT r.workflow_id FROM agent_runs r JOIN run_outcome_checks c ON c.run_id=r.id
        WHERE r.id=$1::text::uuid AND c.claim_token=$2::text::uuid",
    )
    .bind(run)
    .bind(claim)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    ctx.tx.commit().await?;
    let Some(workflow) = workflow else {
        return Ok(Verdict::Skipped);
    };
    let observed = observe(execution, &workflow).await;
    let mut ctx = service_scope(db.begin().await?, tenant).await?;
    // Lock in the same order as the owner-abandonment path, and verify the lease again after I/O.
    let row=sqlx::query("SELECT state,task_id::text AS task,company_id::text AS company,usage::text,
        worker_pool_id IS NOT NULL AS pooled,cancel_requested_at IS NOT NULL AS cancel_requested FROM agent_runs WHERE id=$1::text::uuid FOR UPDATE")
        .bind(run).fetch_optional(&mut *ctx.tx).await?;
    let Some(row) = row else {
        return Ok(Verdict::Skipped);
    };
    let checks:Option<i32>=sqlx::query_scalar("SELECT checks FROM run_outcome_checks WHERE run_id=$1::text::uuid AND claim_token=$2::text::uuid
        AND state IN ('watching','unknown') FOR UPDATE").bind(run).bind(claim).fetch_optional(&mut *ctx.tx).await?;
    let Some(checks) = checks else {
        return Ok(Verdict::Skipped);
    };
    let id = RequestId(uuid::Uuid::new_v4().to_string());
    let verdict = if !matches!(row.try_get::<&str, _>("state")?, "queued" | "running") {
        note(&mut ctx.tx, run, "closed", None, None, 0).await?;
        Verdict::Skipped
    } else {
        match observed {
            Observation::Watching(status) => {
                note(&mut ctx.tx, run, "watching", Some(status), None, 300).await?;
                Verdict::Running
            }
            Observation::Unknown(status, detail) => {
                let next = if status == "NOT_FOUND" {
                    3600
                } else {
                    (60 * (1 << checks.clamp(0, 5))).min(1800)
                };
                if let Some(episode) = note(
                    &mut ctx.tx,
                    run,
                    "unknown",
                    Some(status),
                    Some(&detail),
                    next,
                )
                .await?
                {
                    change::Change{tenant:&ctx.tenant,user:&ctx.user,id:&id,key:run,kind:"agent_run",version:1}.record_as(&mut ctx.tx,"service","agent_run.outcome_unknown_persisted","RunOutcomeUnknownPersisted",
                    json!({"workflowStatus":status,"observations":2}),json!({"runId":run,"taskId":row.try_get::<&str,_>("task")?,"episode":episode})).await?;
                }
                Verdict::Unknown
            }
            Observation::Ended(status, at) => {
                recover(&mut ctx, run, &row, status, at, &id).await?;
                Verdict::Recovered
            }
        }
    };
    ctx.tx.commit().await?;
    Ok(verdict)
}

pub(crate) async fn reconcile(
    db: &PgPool,
    execution: &ExecutionService,
    after: i32,
) -> Result<Pass, Problem> {
    // The check has both (tenant_id,run_id) and run_id unique constraints. Concurrent
    // first inserts can conflict on the second index outside the claim function's upsert.
    // Serialize just the claim statement, releasing the lock before contacting Temporal.
    let mut tx = db.begin().await?;
    let available: bool = sqlx::query_scalar(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('aicos-run-outcome-claim',0))",
    )
    .fetch_one(&mut *tx)
    .await?;
    if !available {
        return Ok(Pass::default());
    }
    let claims: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT tenant_id::text,run_id::text,claim_token::text
        FROM auth.claim_overdue_run_outcomes(20,120,$1)",
    )
    .bind(after)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let mut report = Pass {
        claimed: claims.len(),
        ..Pass::default()
    };
    for (tenant, run, claim) in claims {
        match one(db, execution, tenant, &run, &claim).await {
            Ok(Verdict::Recovered) => report.recovered += 1,
            Ok(Verdict::Running) => report.running += 1,
            Ok(Verdict::Skipped) => report.skipped += 1,
            Ok(Verdict::Unknown) => report.unknown += 1,
            Err(e) => {
                eprintln!(
                    "Run outcome {run} could not be reconciled ({})",
                    e.description().1
                );
                report.unknown += 1
            }
        }
    }
    Ok(report)
}

pub(crate) async fn pass(app: &App) -> Result<usize, Problem> {
    Ok(reconcile(&app.db, &app.execution, 300).await?.claimed)
}
