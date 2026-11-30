//! Commit the run's effect fence before contacting Temporal. A leased delivery survives a restart.
use super::*;
use aicos_temporal::ExecutionService;
use axum::{Router, http::StatusCode, routing::post};
use sqlx::PgPool;

pub fn router() -> Router<App> {
    Router::new().route("/v1/agent-runs/{run_id}/cancel", post(handler))
}

pub(super) async fn lock_visible_run(tx: &mut Tx, key: &str) -> Result<(), Problem> {
    sqlx::query("SELECT 1 FROM agent_runs WHERE id=$1::text::uuid")
        .bind(key)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    sqlx::query("SELECT run_effect_lock($1::text::uuid)")
        .bind(key)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn request(tx: &mut Tx, change: &change::Change<'_>) -> Result<(), Problem> {
    let key = change.key;
    lock_visible_run(tx, key).await?;
    let (state, repeated, pooled): (String, bool, bool) = sqlx::query_as(
        "SELECT state, cancel_requested_at IS NOT NULL, worker_pool_id IS NOT NULL
         FROM agent_runs WHERE id=$1::text::uuid FOR NO KEY UPDATE",
    )
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    if !matches!(state.as_str(), "running" | "queued") {
        return Err(Problem::LifecycleConflict(format!(
            "The run already ended ({state})."
        )));
    }
    if repeated {
        return Ok(());
    }
    sqlx::query(
        "UPDATE agent_runs SET cancel_requested_at=date_trunc('milliseconds',clock_timestamp()),
        cancel_requested_by=$2::text::uuid WHERE id=$1::text::uuid",
    )
    .bind(key)
    .bind(change.user)
    .execute(&mut **tx)
    .await?;
    sqlx::query("INSERT INTO run_cancellations(tenant_id,company_id,run_id,workflow_id,requested_by,requested_at)
        SELECT tenant_id,company_id,id,workflow_id,cancel_requested_by,cancel_requested_at
        FROM agent_runs WHERE id=$1::text::uuid")
        .bind(key).execute(&mut **tx).await?;
    if pooled {
        sqlx::query("UPDATE pool_jobs SET status='cancelled',lease_expires_at=NULL,finished_at=clock_timestamp()
        WHERE run_id=$1::text::uuid AND status IN ('queued','leased')")
            .bind(key).execute(&mut **tx).await?;
    }
    change
        .record(
            tx,
            "agent_run.cancel_requested",
            "AgentRunCancelRequested",
            json!({}),
            json!({"runId":key}),
        )
        .await
}

async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.start").await?;
        let key = uuid_param("runId", &key)?;
        let change = change::Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &id,
            key: &key,
            kind: "agent_run",
            version: 1,
        };
        request(&mut ctx.tx, &change).await?;
        ctx.tx.commit().await?;
        if deliver(&app.db, &app.execution, &change, None)
            .await
            .is_err()
        {
            eprintln!("Cancellation for run {key} remains available for recovery");
        }
        let mut tx = actor_tx(&app.db, &change).await?;
        let run = tasks::run_view(&mut tx, &key).await?;
        tx.commit().await?;
        Ok::<_, Problem>((StatusCode::ACCEPTED, Entity(run)).into_response())
    }
    .await;
    result.unwrap_or_else(|p| p.response(&id))
}

async fn actor_tx(db: &PgPool, change: &change::Change<'_>) -> Result<Tx, Problem> {
    let mut tx = db.begin().await?;
    sqlx::query("SELECT set_config('app.user_id',$1,true),set_config('app.tenant_id',$2,true)")
        .bind(change.user)
        .bind(change.tenant)
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

enum Delivery {
    Delivered,
    Settled,
    Pending,
}

async fn deliver(
    db: &PgPool,
    execution: &ExecutionService,
    change: &change::Change<'_>,
    claim: Option<&str>,
) -> Result<Delivery, Problem> {
    let mut tx = actor_tx(db, change).await?;
    let record: Option<(String, String, bool)> = sqlx::query_as(
        "SELECT c.workflow_id,r.state,coalesce(d.state='pending',false) FROM run_cancellations c
         JOIN agent_runs r ON r.id=c.run_id LEFT JOIN run_dispatches d ON d.run_id=c.run_id
         WHERE c.run_id=$1::text::uuid AND c.state='pending'
           AND ($2::text IS NULL OR c.claim_token=$2::text::uuid)",
    )
    .bind(change.key)
    .bind(claim)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    let Some((workflow, state, dispatching)) = record else {
        return Ok(Delivery::Settled);
    };
    let outcome = if !matches!(state.as_str(), "running" | "queued") {
        Ok("run_ended")
    } else if dispatching {
        Err("the run is still being handed to its workflow".to_owned())
    } else {
        execution
            .cancel_workflow(&workflow)
            .await
            .map(|accepted| {
                if accepted {
                    "delivered"
                } else {
                    "workflow_closed"
                }
            })
            .map_err(|e| e.to_string().chars().take(2000).collect())
    };
    let mut tx = actor_tx(db, change).await?;
    let delivery = match outcome {
        Ok(state) => {
            let update = sqlx::query("UPDATE run_cancellations SET state=$2,settled_at=clock_timestamp()
                WHERE run_id=$1::text::uuid AND state='pending' AND ($3::text IS NULL OR claim_token=$3::text::uuid)")
                .bind(change.key).bind(state).bind(claim).execute(&mut *tx).await?;
            if update.rows_affected() == 1 && claim.is_some() {
                change
                    .record_as(
                        &mut tx,
                        "service",
                        "agent_run.cancel_recovered",
                        "AgentRunCancelRecovered",
                        json!({"state":state}),
                        json!({"runId":change.key,"state":state}),
                    )
                    .await?;
            }
            if state == "delivered" && update.rows_affected() == 1 {
                Delivery::Delivered
            } else {
                Delivery::Settled
            }
        }
        Err(message) => {
            let update = sqlx::query("UPDATE run_cancellations SET attempts=attempts+1,last_error=$2,
                due_at=now()+make_interval(secs=>least(300,15*(1<<least(attempts,5))))
                WHERE run_id=$1::text::uuid AND state='pending' AND ($3::text IS NULL OR claim_token=$3::text::uuid)")
                .bind(change.key).bind(message).bind(claim).execute(&mut *tx).await?;
            if update.rows_affected() == 1 {
                Delivery::Pending
            } else {
                Delivery::Settled
            }
        }
    };
    tx.commit().await?;
    Ok(delivery)
}

#[derive(Default, Serialize)]
pub(crate) struct Pass {
    claimed: usize,
    delivered: usize,
    settled: usize,
    pending: usize,
}

pub(crate) async fn reconcile(db: &PgPool, execution: &ExecutionService) -> anyhow::Result<Pass> {
    let claims: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT tenant_id::text,run_id::text,claim_token::text
        FROM auth.claim_pending_run_cancellations(20,60)",
    )
    .fetch_all(db)
    .await?;
    let mut pass = Pass {
        claimed: claims.len(),
        ..Default::default()
    };
    for (tenant, run, claim) in claims {
        match recover(db, execution, &tenant, &run, &claim).await {
            Ok(Delivery::Delivered) => pass.delivered += 1,
            Ok(Delivery::Settled) => pass.settled += 1,
            Ok(Delivery::Pending) => pass.pending += 1,
            Err(_) => {
                eprintln!("Cancellation for run {run} could not be reconciled");
                pass.pending += 1;
            }
        }
    }
    Ok(pass)
}

async fn recover(
    db: &PgPool,
    execution: &ExecutionService,
    tenant: &str,
    run: &str,
    claim: &str,
) -> Result<Delivery, Problem> {
    let mut tx = db.begin().await?;
    let user: String = sqlx::query_scalar("SELECT auth.service_principal($1::text::uuid)::text")
        .bind(tenant)
        .fetch_one(&mut *tx)
        .await?;
    sqlx::query("SELECT set_config('app.user_id',$1,true),set_config('app.tenant_id',$2,true)")
        .bind(&user)
        .bind(tenant)
        .execute(&mut *tx)
        .await?;
    let correlation: Option<Option<String>> = sqlx::query_scalar("SELECT correlation_id::text FROM agent_runs
        JOIN run_cancellations c ON c.run_id=agent_runs.id WHERE c.run_id=$1::text::uuid AND c.claim_token=$2::text::uuid AND c.state='pending'")
        .bind(run).bind(claim).fetch_optional(&mut *tx).await?;
    tx.commit().await?;
    let Some(correlation) = correlation else {
        return Ok(Delivery::Settled);
    };
    let id = RequestId(correlation.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()));
    let change = change::Change {
        tenant,
        user: &user,
        id: &id,
        key: run,
        kind: "agent_run",
        version: 1,
    };
    deliver(db, execution, &change, Some(claim)).await
}
