//! Reconcile overdue planning workflows under the tenant service principal.
use aicos_workflows::connection;
use anyhow::{Context, Result, ensure};
use prost::Message;
use serde::Serialize;
use serde_json::json;
use sqlx::{PgPool, Postgres, Row, Transaction, postgres::PgPoolOptions};
use std::{env, time::Duration};
use temporalio_client::{
    Client, UntypedWorkflow, WorkflowExecutionStatus, errors::WorkflowInteractionError,
};
use temporalio_common::protos::google::rpc::Status;
use uuid::Uuid;

type Tx = Transaction<'static, Postgres>;
#[derive(Default, Serialize)]
struct Pass {
    claimed: usize,
    failed: usize,
    inconclusive: usize,
    skipped: usize,
}
enum Outcome {
    Failed,
    Inconclusive,
    Skipped,
}
struct Verdict {
    status: &'static str,
    measured: bool,
    reason: String,
}

async fn verdict(client: &Client, run: &str) -> Result<Option<Verdict>> {
    let handle = client.get_workflow_handle::<UntypedWorkflow>(format!("plan-draft-{run}"));
    let result =
        tokio::time::timeout(Duration::from_secs(10), handle.describe(Default::default())).await?;
    let status = match result {
        Ok(d) => match d.status() {
            WorkflowExecutionStatus::Completed => "COMPLETED",
            WorkflowExecutionStatus::Failed => "FAILED",
            WorkflowExecutionStatus::Canceled => "CANCELLED",
            WorkflowExecutionStatus::Terminated => "TERMINATED",
            WorkflowExecutionStatus::TimedOut => "TIMED_OUT",
            _ => return Ok(None),
        },
        Err(WorkflowInteractionError::NotFound(grpc)) => {
            // A missing namespace can also return gRPC NOT_FOUND. It says nothing about a run.
            if !grpc.details().is_empty() {
                let details = Status::decode(grpc.details())?;
                if details.details.iter().any(|d| {
                    d.type_url.ends_with("NamespaceNotFoundFailure")
                        || d.type_url.ends_with("MultiOperationExecutionFailure")
                }) {
                    return Ok(None);
                }
            }
            return Ok(Some(Verdict {
                status: "NOT_FOUND",
                measured: true,
                reason: "The planning run was never started by the execution service, so nothing was generated and no model was called. Draft again.".into(),
            }));
        }
        Err(e) => return Err(e.into()),
    };
    let reason = format!(
        "The planning run ended ({}) without recording a result, so no tasks were proposed. It may have called the model, so its usage is unknown. Draft again.",
        status.to_ascii_lowercase().replace('_', " ")
    );
    Ok(Some(Verdict {
        status,
        measured: false,
        reason,
    }))
}

async fn service_tx(db: &PgPool, tenant: &str) -> Result<(Tx, String)> {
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
    Ok((tx, user))
}

async fn reconcile(
    db: &PgPool,
    client: &mut Option<Client>,
    tenant: &str,
    draft: &str,
    claim: &str,
) -> Result<Outcome> {
    let (mut tx, _) = service_tx(db, tenant).await?;
    let run: Option<String> = sqlx::query_scalar(
        "SELECT planning_run_id::text FROM plan_drafts
        WHERE id=$1::text::uuid AND reconcile_claim_token=$2::text::uuid AND status='generating'",
    )
    .bind(draft)
    .bind(claim)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    let Some(run) = run else {
        return Ok(Outcome::Skipped);
    };
    if client.is_none() {
        *client =
            Some(tokio::time::timeout(Duration::from_secs(10), connection::connect()).await??);
    }
    let Some(v) = verdict(
        client.as_ref().context("workflow client unavailable")?,
        &run,
    )
    .await?
    else {
        return Ok(Outcome::Inconclusive);
    };
    let (mut tx, user) = service_tx(db, tenant).await?;
    let objective: Option<String> = sqlx::query_scalar(
        "UPDATE plan_drafts
            SET status='failed', failure_reason=$4, usage_measured=$5, updated_by=$6::text::uuid
          WHERE id=$1::text::uuid AND reconcile_claim_token=$2::text::uuid
            AND planning_run_id=$3::text::uuid AND status='generating'
          RETURNING objective_id::text",
    )
    .bind(draft)
    .bind(claim)
    .bind(run)
    .bind(v.reason)
    .bind(v.measured)
    .bind(&user)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(objective) = objective else {
        tx.commit().await?;
        return Ok(Outcome::Skipped);
    };
    let correlation = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO audit_events
            (tenant_id, actor_type, actor_id, action, resource_type, resource_id, correlation_id, event_metadata)
         VALUES ($1::text::uuid, 'service', $2::text::uuid, 'plan_draft.failed', 'plan_draft',
                 $3::text::uuid, $4::text::uuid, $5::text::jsonb)",
    )
    .bind(tenant)
    .bind(&user)
    .bind(draft)
    .bind(&correlation)
    .bind(json!({"workflowStatus":v.status,"usageMeasured":v.measured,"stranded":true}).to_string())
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO outbox_events
            (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
         VALUES ($1::text::uuid, 'PlanDraftFailed', 'plan_draft', $2::text::uuid, 1, $3::text::jsonb)",
    )
    .bind(tenant)
    .bind(draft)
    .bind(json!({"draftId":draft,"objectiveId":objective,"correlationId":correlation,"actorId":user}).to_string())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Outcome::Failed)
}

#[tokio::main]
async fn main() -> Result<()> {
    let options = aicos_postgres::connect_options(
        &env::var("DATABASE_URL").context("DATABASE_URL is required")?,
    )?;
    ensure!(
        !matches!(options.get_username(), "postgres" | "aicos_owner"),
        "DATABASE_URL must use the runtime role"
    );
    let db = PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(10))
        .connect_with(options.application_name("aicos-reconcile-plans"))
        .await?;
    let claims = sqlx::query(
        "SELECT tenant_id::text, draft_id::text, claim_token::text
           FROM auth.claim_stranded_plan_drafts(20,120)",
    )
    .fetch_all(&db)
    .await?;
    let mut pass = Pass {
        claimed: claims.len(),
        ..Default::default()
    };
    let mut client = None;
    for row in claims {
        let draft = row.try_get("draft_id")?;
        match reconcile(
            &db,
            &mut client,
            row.try_get("tenant_id")?,
            draft,
            row.try_get("claim_token")?,
        )
        .await
        {
            Ok(Outcome::Skipped) => pass.skipped += 1,
            Ok(Outcome::Failed) => pass.failed += 1,
            Ok(Outcome::Inconclusive) => pass.inconclusive += 1,
            Err(e) => {
                eprintln!("plan draft {draft} reconciliation inconclusive: {e}");
                pass.inconclusive += 1;
            }
        }
    }
    db.close().await;
    println!("{}", serde_json::to_string(&pass)?);
    Ok(())
}
