use super::{RunActivities, Tx, pool_compat, rejected};
use aicos_api_core::envelope::WorkEnvelope;
use serde_json::Value;
use sqlx::Row;
use std::time::{Duration, Instant};
use temporalio_sdk::activities::{ActivityContext, ActivityError};

pub(super) fn fence_error(err: sqlx::Error) -> ActivityError {
    if let Some(db) = err.as_database_error() {
        for (prefix, kind) in [
            ("run_cancel_requested: ", "RunCancelRequested"),
            ("run_deadline_passed: ", "RunDeadlinePassed"),
            ("run_effect_refused: ", "RunEffectRefused"),
        ] {
            if let Some(start) = db.message().find(prefix) {
                return rejected(
                    kind,
                    db.message()[start..]
                        .lines()
                        .next()
                        .unwrap_or("")
                        .chars()
                        .take(500)
                        .collect::<String>(),
                );
            }
        }
    }
    err.into()
}

impl RunActivities {
    pub(super) async fn require_pool(
        &self,
        tx: &mut Tx,
        scope: &WorkEnvelope,
    ) -> Result<(String, String), ActivityError> {
        let row = sqlx::query(
            "SELECT r.company_id::text AS company, r.worker_pool_id::text AS pool,
             EXISTS(SELECT 1 FROM worker_pools p WHERE p.id=r.worker_pool_id AND
             p.company_id=r.company_id AND p.status='active') AS active FROM agent_runs r WHERE r.id=$1::text::uuid"
        ).bind(&scope.run_id).fetch_optional(&mut **tx).await?.ok_or_else(||rejected("RunNotFound","run not found for this envelope"))?;
        let pool = row
            .try_get::<Option<String>, _>("pool")?
            .ok_or_else(|| rejected("PoolUnavailable", "the run has no private worker pool"))?;
        if !self.pools_enabled {
            return Err(rejected(
                "PoolUnavailable",
                "private worker pools are disabled on this deployment (WORKER_POOLS_ENABLED is not true)",
            ));
        }
        if !row.try_get::<bool, _>("active")? {
            return Err(rejected(
                "PoolUnavailable",
                "the run's private worker pool was revoked",
            ));
        }
        Ok((row.try_get("company")?, pool))
    }

    async fn dispatch_job(
        &self,
        scope: &WorkEnvelope,
        seq: i32,
        kind: &str,
        body: &str,
    ) -> Result<String, ActivityError> {
        let mut tx = self.transaction(scope).await?;
        sqlx::query("SELECT run_effect_lock($1::text::uuid)")
            .bind(&scope.run_id)
            .execute(&mut *tx)
            .await
            .map_err(fence_error)?;
        let (company, pool) = self.require_pool(&mut tx, scope).await?;
        sqlx::query("UPDATE pool_jobs SET status='cancelled',lease_expires_at=NULL,finished_at=now() WHERE run_id=$1::text::uuid AND status IN ('queued','leased')")
            .bind(&scope.run_id).execute(&mut *tx).await?;
        let id=sqlx::query_scalar::<_,String>(
            "INSERT INTO pool_jobs(tenant_id,company_id,pool_id,run_id,seq,kind,input)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7::text::jsonb) RETURNING id::text"
        ).bind(&scope.tenant_id).bind(company).bind(pool).bind(&scope.run_id).bind(seq).bind(kind).bind(body).fetch_one(&mut *tx).await.map_err(fence_error)?;
        tx.commit().await.map_err(fence_error)?;
        Ok(id)
    }

    async fn poll_job(
        &self,
        scope: &WorkEnvelope,
        id: &str,
        polls: i32,
    ) -> Result<Value, ActivityError> {
        let mut tx = self.transaction(scope).await?;
        // The order determines the reason when both the last lease and the run deadline elapsed.
        for sql in [
            "UPDATE pool_jobs SET status='expired',lease_expires_at=NULL,finished_at=now(),error_type='PoolJobExpired',error_message='the private worker pool leased the job 3 times without returning a result' WHERE id=$1::text::uuid AND status='leased' AND lease_expires_at<=now() AND attempts>=3",
            "UPDATE pool_jobs SET status='expired',lease_expires_at=NULL,finished_at=now(),error_type='RunDeadlinePassed',error_message='the run''s time limit ended before the private worker pool finished this work' WHERE id=$1::text::uuid AND deadline_at<=clock_timestamp() AND (status='queued' OR (status='leased' AND lease_expires_at<=now()))",
            "UPDATE pool_jobs SET status='queued',lease_expires_at=NULL WHERE id=$1::text::uuid AND status='leased' AND lease_expires_at<=now() AND attempts<3",
        ] {
            sqlx::query(sql).bind(id).execute(&mut *tx).await?;
        }
        let job=sqlx::query_scalar::<_,Value>(
            "SELECT to_jsonb(j) FROM (SELECT p.status,p.result,p.error_type,p.error_message,p.retryable,p.passed_over_version,
             p.operation,p.needs,r.cancel_requested_at IS NOT NULL AS cancel_requested FROM pool_jobs p JOIN agent_runs r ON r.id=p.run_id
             WHERE p.id=$1::text::uuid) j"
        ).bind(id).fetch_one(&mut *tx).await?;
        if job["status"] == "queued" || job["status"] == "leased" {
            self.require_pool(&mut tx, scope).await?;
        } else {
            // ADR-0196: when this wait noticed the finished job (once per job; the database's
            // clock), and how many poll transactions it took.
            sqlx::query("SELECT auth.pool_job_observed($1::text::uuid,'observed',$2,NULL)")
                .bind(id)
                .bind(polls)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(job)
    }

    /// ADR-0196: the pickup timeout as a phase of the job, before the job is cancelled.
    async fn record_pickup_timeout(&self, scope: &WorkEnvelope, id: &str, job: &Value, polls: i32) {
        let detail = if job["passed_over_version"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
        {
            "passed_over"
        } else {
            "no_worker"
        };
        let recorded = async {
            let mut tx = self.transaction(scope).await?;
            sqlx::query("SELECT auth.pool_job_observed($1::text::uuid,'pickup_timeout',$2,$3)")
                .bind(id)
                .bind(polls)
                .bind(detail)
                .execute(&mut *tx)
                .await?;
            tx.commit().await
        }
        .await;
        if let Err(e) = recorded {
            eprintln!("private pool pickup timeout could not be recorded: {e}");
        }
    }

    async fn wait_job(
        &self,
        ctx: &ActivityContext,
        scope: &WorkEnvelope,
        id: &str,
        kind: &str,
        input: &Value,
    ) -> Result<Value, ActivityError> {
        let mut queued_since = Instant::now();
        let mut cancelled_at = None;
        let mut polls: i32 = 0;
        loop {
            ctx.record_heartbeat(()).await?;
            polls = polls.saturating_add(1);
            let job = self.poll_job(scope, id, polls).await?;
            match job["status"].as_str() {
                Some("completed") => return Ok(job["result"].clone()),
                Some("failed" | "expired") => return pool_compat::failed(&job, kind, input),
                Some("cancelled") => {
                    if job["cancel_requested"] == true {
                        return Err(rejected(
                            "RunCancelRequested",
                            "run_cancel_requested: cancellation of this run was requested; no further effect is authorized",
                        ));
                    }
                    if cancelled_at.get_or_insert_with(Instant::now).elapsed()
                        > Duration::from_secs(30)
                    {
                        return Err(rejected("PoolJobCancelled", "the pool job was cancelled"));
                    }
                }
                Some("queued")
                    if queued_since.elapsed() > Duration::from_secs(self.pickup_seconds) =>
                {
                    self.record_pickup_timeout(scope, id, &job, polls).await;
                    return Err(pool_compat::pickup(&job, self.pickup_seconds));
                }
                Some("queued") => (),
                _ => queued_since = Instant::now(),
            }
            tokio::select! {
                _=ctx.cancelled()=>return Err(ActivityError::cancelled()),
                _=tokio::time::sleep(Duration::from_millis(500))=>()
            }
        }
    }

    pub(super) async fn job(
        &self,
        ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        let scope = self.envelope(input["token"].as_str().unwrap_or(""))?;
        let kind = input["kind"]
            .as_str()
            .ok_or_else(|| rejected("PoolInputInvalid", "pool job requires a kind"))?;
        let seq = input["seq"]
            .as_i64()
            .and_then(|v| i32::try_from(v).ok())
            .ok_or_else(|| rejected("PoolInputInvalid", "pool job requires an event sequence"))?;
        let body = aicos_js_json::stringify::ordinary(&input["input"]);
        if body.len() > 1_048_576 {
            return Err(rejected(
                "PoolJobTooLarge",
                "the pool job input exceeds 1048576 bytes",
            ));
        }
        let id = self.dispatch_job(&scope, seq, kind, &body).await?;
        let result = self
            .wait_job(&ctx, &scope, &id, kind, &input["input"])
            .await;
        if result.is_err() {
            // A late retry must leave the replacement attempt alone.
            let cleanup=async{
                let mut tx=self.transaction(&scope).await?;
                sqlx::query("UPDATE pool_jobs SET status='cancelled',lease_expires_at=NULL,finished_at=now() WHERE id=$1::text::uuid AND status IN ('queued','leased')")
                    .bind(&id).execute(&mut *tx).await?;
                tx.commit().await
            }.await;
            if let Err(e) = cleanup {
                eprintln!("open private pool job could not be closed: {e}");
            }
        }
        result
    }
}
