//! Deliver committed runs using their persisted execution route and deterministic workflow id.
mod settle;
use super::{change::Change, *};
use aicos_temporal::{ExecutionService, StartFailure};
use sqlx::PgPool;
use std::time::Duration;

pub(crate) struct Dispatcher<'a> {
    pub(crate) db: &'a PgPool,
    pub(crate) execution: &'a ExecutionService,
    pub(crate) signing_key: &'a [u8],
}
pub(crate) enum Delivery {
    Started,
    Refused,
    Pending,
    Skipped,
}

struct Refusal {
    reason: String,
    problem: Option<Problem>,
    end: Option<End>,
}
enum End {
    Cancelled,
    Failed,
}
enum Decision {
    Started,
    Refused(Refusal),
    Pending(String),
    /// ADR-0221: waiting for capacity or held behind a fence or budget until the deadline.
    Held(String, Option<String>),
}

fn refused(reason: &str, problem: Option<Problem>, end: Option<End>) -> Decision {
    Decision::Refused(Refusal {
        reason: reason.into(),
        problem,
        end,
    })
}
impl Dispatcher<'_> {
    async fn decide(&self, c: &Change<'_>, r: &PgRow, recovery: bool) -> Result<Decision, Problem> {
        if r.try_get::<&str, _>("run_state")? != "queued" {
            return Ok(
                if r.try_get::<Option<&str>, _>("outcome")? == Some("dispatch_failed") {
                    refused(
                        r.try_get::<Option<&str>, _>("failure_reason")?
                            .unwrap_or("The run was not started."),
                        None,
                        None,
                    )
                } else {
                    Decision::Started
                },
            );
        }
        let workflow: &str = r.try_get("workflow_id")?;
        if r.try_get("cancel_requested")? {
            return Ok(match self.execution.workflow_exists(workflow).await {
                Ok(false) => refused(
                    "The run was cancelled before the execution service started it.",
                    None,
                    Some(End::Cancelled),
                ),
                Ok(true) => match self.execution.cancel_workflow(workflow).await {
                    Ok(_) => Decision::Started,
                    Err(_) => {
                        Decision::Pending("Workflow cancellation could not be confirmed.".into())
                    }
                },
                Err(_) => Decision::Pending(
                    "The execution service could not describe the workflow.".into(),
                ),
            });
        }
        if r.try_get::<bool, _>("pooled")? && !r.try_get::<bool, _>("online")? {
            let state = if r.try_get::<Option<&str>, _>("pool_status")? == Some("revoked") {
                "was revoked".into()
            } else if let Some(seen) = r.try_get::<Option<&str>, _>("seen")? {
                format!("was last seen at {seen}")
            } else {
                "has never connected".into()
            };
            let name = r.try_get::<Option<&str>, _>("pool_name")?.unwrap_or("");
            let detail = format!(
                "The agent's private worker pool is offline (no heartbeat in the last 2 minutes). Run {} was not started (dispatch_failed) and the task is ready again.",
                c.key
            );
            return Ok(refused(
                &format!(
                    "pool_offline: the private worker pool {name} {state}; the run was not started."
                ),
                Some(Problem::PoolOffline(detail)),
                Some(End::Failed),
            ));
        }
        let duration: i32 = r.try_get("duration")?;
        // ADR-0221: one admission claim for every start, direct or recovered.
        let mut tx = c.transaction(self.db).await?;
        let admission = crate::resources::admission::reservations::admit(
            &mut tx,
            c.key,
            duration.saturating_add(900),
        )
        .await?;
        tx.commit().await?;
        match admission.state.as_str() {
            "admitted" => {}
            "queued" | "held" => {
                return Ok(Decision::Held(
                    format!(
                        "admission_{}: {}",
                        admission.state,
                        admission.reason.as_deref().unwrap_or("waiting")
                    ),
                    admission.deadline,
                ));
            }
            "expired" => {
                return Ok(refused(
                    "admission_expired: the run waited past its admission deadline and was not started.",
                    Some(Problem::NotReadyDetail(
                        "The run waited past its admission deadline and was not started. The task is ready again.".into(),
                    )),
                    Some(End::Failed),
                ));
            }
            _ => {
                return Ok(Decision::Pending(
                    "The run's admission is already settled.".into(),
                ));
            }
        }
        let exp = chrono::Utc::now().timestamp() + i64::from(duration) + 3600;
        let token = aicos_api_core::envelope::sign(
            &json!({"runId":c.key,"tenantId":c.tenant,"exp":exp}).to_string(),
            self.signing_key,
        );
        let timeout =
            Duration::from_secs(u64::try_from(duration).map_err(|_| Problem::Internal)? + 600);
        Ok(match self.execution.start_run(workflow,r.try_get::<&str,_>("execution_route")?=="ledger",&token,timeout).await{
            Ok(())=>Decision::Started,
            Err(StartFailure::Ambiguous(message))=>Decision::Pending(message),
            Err(StartFailure::Unreachable) if recovery=>Decision::Pending("The execution service could not be reached.".into()),
            Err(_)=>refused("The run could not be handed to the execution service.",Some(Problem::NotReadyDetail("The execution service is unavailable. The run was not started and the task is ready again.".into())),Some(End::Failed)),
        })
    }
    pub(super) async fn deliver(
        &self,
        c: &Change<'_>,
        claim: Option<&str>,
    ) -> Result<Delivery, Problem> {
        let mut tx = c.transaction(self.db).await?;
        let r = sqlx::query(include_str!("dispatch/pending.sql"))
            .bind(c.key)
            .bind(claim)
            .fetch_optional(&mut *tx)
            .await?;
        tx.commit().await?;
        let Some(r) = r else {
            return Ok(Delivery::Skipped);
        };
        let decision = self.decide(c, &r, claim.is_some()).await?;
        settle::apply(self.db, c, &r, claim, decision).await
    }
}

#[derive(Default, Serialize)]
pub(crate) struct Pass {
    pub(crate) claimed: usize,
    started: usize,
    refused: usize,
    pending: usize,
    skipped: usize,
}
impl Pass {
    pub(in crate::resources) fn record(&mut self, outcome: Delivery) {
        self.claimed += 1;
        match outcome {
            Delivery::Skipped => self.skipped += 1,
            Delivery::Refused => self.refused += 1,
            Delivery::Pending => self.pending += 1,
            Delivery::Started => self.started += 1,
        }
    }
}

impl Dispatcher<'_> {
    pub(crate) async fn recover(
        &self,
        tenant: &str,
        run: &str,
        claim: &str,
    ) -> Result<Delivery, Problem> {
        let mut tx = self.db.begin().await?;
        let user: String =
            sqlx::query_scalar("SELECT auth.service_principal($1::text::uuid)::text")
                .bind(tenant)
                .fetch_one(&mut *tx)
                .await?;
        sqlx::query("SELECT set_config('app.user_id',$1,true),set_config('app.tenant_id',$2,true)")
            .bind(&user)
            .bind(tenant)
            .execute(&mut *tx)
            .await?;
        let correlation:Option<Option<String>>=sqlx::query_scalar("SELECT r.correlation_id::text FROM agent_runs r JOIN run_dispatches d ON d.run_id=r.id WHERE r.id=$1::text::uuid AND d.claim_token=$2::text::uuid AND d.state='pending'")
            .bind(run).bind(claim).fetch_optional(&mut *tx).await?;
        tx.commit().await?;
        let Some(id) = correlation else {
            return Ok(Delivery::Skipped);
        };
        let id = RequestId(id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()));
        self.deliver(
            &Change {
                tenant,
                user: &user,
                id: &id,
                key: run,
                kind: "agent_run",
                version: 1,
            },
            Some(claim),
        )
        .await
    }
    pub(crate) async fn reconcile(&self) -> anyhow::Result<Pass> {
        let claims:Vec<(String,String,String)>=sqlx::query_as("SELECT tenant_id::text,run_id::text,claim_token::text FROM auth.claim_pending_run_dispatches_routed(20,120)").fetch_all(self.db).await?;
        let mut pass = Pass::default();
        for (tenant, run, claim) in claims {
            let outcome = self.recover(&tenant, &run, &claim).await;
            if outcome.is_err() {
                eprintln!("Dispatch for run {run} could not be reconciled");
            }
            pass.record(outcome.unwrap_or(Delivery::Pending));
        }
        Ok(pass)
    }
}
