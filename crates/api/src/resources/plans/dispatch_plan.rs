//! Durable handoff of a tool-free planning run. The worker and retries share one workflow ID.
use super::{
    change::Change,
    dispatch::{Delivery, Dispatcher, Pass},
    *,
};
use aicos_temporal::StartFailure;

const NEVER_STARTED: &str = "The planning run was never started by the execution service, so nothing was generated and no model was called. Draft again.";
const REFUSED: &str = "The planning run could not be handed to the execution service. Nothing was generated; draft a new plan when it is available.";

async fn pending(
    tx: &mut Tx,
    c: &Change<'_>,
    claim: Option<&str>,
) -> Result<Option<PgRow>, Problem> {
    Ok(sqlx::query("SELECT attempts,expires_at<now() AS expired FROM plan_dispatches WHERE draft_id=$1::text::uuid AND state='pending'
        AND ($2::text IS NULL OR claim_token=$2::text::uuid) FOR UPDATE")
        .bind(c.key).bind(claim).fetch_optional(&mut **tx).await?)
}
async fn draft(tx: &mut Tx, key: &str) -> Result<PgRow, Problem> {
    Ok(sqlx::query("SELECT status,objective_id::text,planning_run_id::text,execution_route,(limits->>'maxDurationSeconds')::int AS seconds
        FROM plan_drafts WHERE id=$1::text::uuid FOR UPDATE").bind(key).fetch_one(&mut **tx).await?)
}

async fn settle(
    tx: &mut Tx,
    c: &Change<'_>,
    row: &PgRow,
    recover: bool,
    refusal: Option<&str>,
) -> Result<Delivery, Problem> {
    let status = if refusal.is_some() {
        "refused"
    } else {
        "started"
    };
    sqlx::query("UPDATE plan_dispatches SET state=$2,settled_at=clock_timestamp(),last_error=coalesce($3,last_error) WHERE draft_id=$1::text::uuid AND state='pending'")
        .bind(c.key).bind(status).bind(refusal).execute(&mut **tx).await?;
    let payload = json!({"draftId":c.key,"objectiveId":row.try_get::<&str,_>("objective_id")?});
    let actor = if recover { "service" } else { "human" };
    if let Some(reason) = refusal {
        let failed=sqlx::query("UPDATE plan_drafts SET status='failed',failure_reason=$2,usage_measured=true,updated_by=$3::text::uuid WHERE id=$1::text::uuid AND status IN ('draft','generating')")
            .bind(c.key).bind(reason).bind(c.user).execute(&mut **tx).await?;
        if failed.rows_affected() > 0 {
            c.record_as(
                tx,
                actor,
                "plan_draft.failed",
                "PlanDraftFailed",
                json!({"dispatch":"refused","usageMeasured":true}),
                payload,
            )
            .await?;
        }
        Ok(Delivery::Refused)
    } else {
        if recover {
            c.record_as(tx,actor,"plan_draft.dispatch_recovered","PlanDraftDispatchRecovered",
                json!({"planningRunId":row.try_get::<&str,_>("planning_run_id")?,"executionRoute":row.try_get::<&str,_>("execution_route")?}),payload).await?;
        }
        Ok(Delivery::Started)
    }
}

impl Dispatcher<'_> {
    pub(in crate::resources) async fn deliver_plan(
        &self,
        c: &Change<'_>,
        claim: Option<&str>,
    ) -> Result<Delivery, Problem> {
        let recovery = claim.is_some();
        let mut tx = c.transaction(self.db).await?;
        let Some(record) = pending(&mut tx, c, claim).await? else {
            tx.commit().await?;
            return Ok(Delivery::Skipped);
        };
        let row = draft(&mut tx, c.key).await?;
        let expired: bool = record.try_get("expired")?;
        let status: &str = row.try_get("status")?;
        let fresh = status == "draft";
        let duration =
            u32::try_from(row.try_get::<i32, _>("seconds")?).map_err(|_| Problem::Internal)?;
        match status {
            "ready" | "applied" | "failed" => {
                let result = settle(&mut tx, c, &row, recovery, None).await?;
                tx.commit().await?;
                return Ok(result);
            }
            "cancelled" => {
                tx.commit().await?;
                return Ok(Delivery::Skipped);
            }
            "draft" if expired => {
                let result = settle(&mut tx, c, &row, recovery, Some(NEVER_STARTED)).await?;
                tx.commit().await?;
                return Ok(result);
            }
            "draft" => {
                sqlx::query("UPDATE plan_drafts SET status='generating',dispatch_deadline=clock_timestamp()+make_interval(secs=>$2),updated_by=$3::text::uuid WHERE id=$1::text::uuid")
                    .bind(c.key).bind(f64::from(duration)+900.).bind(c.user).execute(&mut *tx).await?;
            }
            "generating" => {}
            _ => return Err(Problem::Internal),
        }
        tx.commit().await?;

        let run: &str = row.try_get("planning_run_id")?;
        let workflow = format!("plan-draft-{run}");
        let prior = if fresh {
            Ok(false)
        } else {
            self.execution.workflow_exists(&workflow).await
        };
        let outcome = match prior {
            Ok(true) => Ok(None),
            Err(_) => Err("The execution service could not describe the planning workflow.".into()),
            Ok(false) if expired && !recovery => return Ok(Delivery::Pending),
            Ok(false) if expired => Ok(Some(NEVER_STARTED)),
            Ok(false) => {
                let token=aicos_api_core::envelope::sign(&json!({"runId":run,"tenantId":c.tenant,"exp":chrono::Utc::now().timestamp()+i64::from(duration)+3600}).to_string(),self.signing_key);
                match self
                    .execution
                    .start_plan(
                        &workflow,
                        row.try_get::<&str, _>("execution_route")? == "ledger",
                        &token,
                        duration,
                    )
                    .await
                {
                    Ok(()) => Ok(None),
                    Err(StartFailure::Refused) => Ok(Some(REFUSED)),
                    Err(StartFailure::Unreachable) => {
                        Err("The execution service could not be reached.".into())
                    }
                    Err(StartFailure::Ambiguous(detail)) => Err(detail),
                }
            }
        };
        let mut tx = c.transaction(self.db).await?;
        if pending(&mut tx, c, claim).await?.is_none() {
            tx.commit().await?;
            return Ok(Delivery::Skipped);
        }
        let result = match outcome {
            Ok(refusal) => {
                let latest = draft(&mut tx, c.key).await?;
                settle(&mut tx, c, &latest, recovery, refusal).await?
            }
            Err(message) => {
                let attempts: i32 = record.try_get("attempts")?;
                let delay = (30_i32 << attempts.clamp(0, 5)).min(600);
                sqlx::query("UPDATE plan_dispatches SET attempts=attempts+1,last_error=left($2,2000),due_at=now()+make_interval(secs=>$3) WHERE draft_id=$1::text::uuid")
                    .bind(c.key).bind(message).bind(f64::from(delay)).execute(&mut *tx).await?;
                Delivery::Pending
            }
        };
        tx.commit().await?;
        Ok(result)
    }

    async fn recover_plan(
        &self,
        tenant: &str,
        key: &str,
        claim: &str,
    ) -> Result<Delivery, Problem> {
        let user: String =
            sqlx::query_scalar("SELECT auth.service_principal($1::text::uuid)::text")
                .bind(tenant)
                .fetch_one(self.db)
                .await?;
        let id = RequestId(uuid::Uuid::new_v4().to_string());
        self.deliver_plan(
            &Change {
                tenant,
                user: &user,
                id: &id,
                key,
                kind: "plan_draft",
                version: 1,
            },
            Some(claim),
        )
        .await
    }
    pub(crate) async fn reconcile_plans(&self) -> anyhow::Result<Pass> {
        let claims:Vec<(String,String,String)>=sqlx::query_as("SELECT tenant_id::text,draft_id::text,claim_token::text FROM auth.claim_pending_plan_dispatches(20,120)").fetch_all(self.db).await?;
        let mut pass = Pass::default();
        for (tenant, key, claim) in claims {
            let outcome = self.recover_plan(&tenant, &key, &claim).await;
            if outcome.is_err() {
                eprintln!("Dispatch for plan {key} could not be reconciled");
            }
            pass.record(outcome.unwrap_or(Delivery::Pending));
        }
        Ok(pass)
    }
}
