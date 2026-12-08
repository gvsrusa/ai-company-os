//! Run-bound activities. Every transaction authenticates the signed envelope before applying RLS.
mod brief;
mod catalog;
pub mod credentials;
mod finish;
pub mod key_rotation;
pub mod model;
mod pool_compat;
mod pool_job;
mod pool_model;
pub(crate) mod publication;
pub(crate) mod runtime_inventory;
pub mod session;
pub mod spend;
mod start;
pub(crate) mod tool;
mod workspace;

use aicos_api_core::envelope::WorkEnvelope;
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use sqlx::{PgPool, Postgres, Transaction, postgres::PgPoolOptions};
use std::{
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use temporalio_common::error::ApplicationFailure;
use temporalio_macros::activities;
use temporalio_sdk::activities::{ActivityContext, ActivityError};

pub fn repository_queue(workflow_queue: &str) -> String {
    format!("{workflow_queue}-repository-activities-v1")
}
pub fn activity_queue(workflow_queue: &str) -> String {
    format!("{workflow_queue}-native-activities-v1")
}
/// ADR-0221 addendum: `startRun` polls its own queue so run starts never wait behind model steps.
pub fn start_queue(workflow_queue: &str) -> String {
    format!("{workflow_queue}-start-activities-v1")
}

pub type Tx = Transaction<'static, Postgres>;

#[derive(Clone)]
pub struct RunActivities {
    db: PgPool,
    key: Arc<[u8]>,
    http: reqwest::Client,
    outbound: Arc<aicos_outbound::Transport>,
    ollama: reqwest::Url,
    loopback_models: bool,
    loopback_integrations: bool,
    model_timeout: Duration,
    secrets: Option<Arc<aicos_vault::Keyring>>,
    /// ADR-0207: the API's credential broker; scoped REST reads go through it when set. Cowork
    /// 14d/14e: also the API base for the run's own session routes ([`session`]).
    broker: Option<reqwest::Url>,
    pub(crate) pools_enabled: bool,
    pub(crate) pickup_seconds: u64,
}

pub(crate) fn rejected(kind: &str, reason: impl Into<String>) -> ActivityError {
    ActivityError::application(
        ApplicationFailure::builder(reason.into())
            .type_name(kind.into())
            .non_retryable(true)
            .build(),
    )
}

impl RunActivities {
    pub async fn from_env() -> Result<Self> {
        let db_url =
            std::env::var("WORKER_DATABASE_URL").context("WORKER_DATABASE_URL is required")?;
        let options = aicos_postgres::connect_options(&db_url)?;
        ensure!(
            options.get_username() == "aicos_worker",
            "WORKER_DATABASE_URL must use the aicos_worker role"
        );
        let key =
            std::env::var("WORKER_ENVELOPE_KEY").context("WORKER_ENVELOPE_KEY is required")?;
        ensure!(
            key.len() >= 32,
            "WORKER_ENVELOPE_KEY must contain at least 32 bytes"
        );
        let db = PgPoolOptions::new()
            .max_connections(8)
            .acquire_timeout(Duration::from_secs(10))
            .connect_with(options.application_name("aicos-hosted-worker"))
            .await?;
        let development = matches!(
            std::env::var("NODE_ENV").as_deref(),
            Ok("development" | "test")
        );
        let enabled = |key: &str| -> Result<bool> {
            match std::env::var(key).as_deref() {
                Ok("true") => Ok(true),
                Ok("false") => Ok(false),
                Ok("") | Err(_) => Ok(development),
                _ => anyhow::bail!("{key} must be true or false"),
            }
        };
        let pools_enabled = enabled("WORKER_POOLS_ENABLED")?;
        let loopback_models = enabled("ALLOW_LOOPBACK_MODEL_ENDPOINTS")?;
        let loopback_integrations = enabled("ALLOW_LOOPBACK_INTEGRATION_TARGETS")?;
        let model_timeout = if std::env::var("NODE_ENV").as_deref() == Ok("test") {
            std::env::var("AICOS_TEST_MODEL_TIMEOUT_MS")
                .ok()
                .map(|s| s.parse())
                .transpose()?
                .unwrap_or(150_000)
        } else {
            150_000
        };
        let pickup_seconds = if std::env::var("NODE_ENV").as_deref() == Ok("test") {
            std::env::var("AICOS_TEST_POOL_PICKUP_SECONDS")
                .ok()
                .map(|s| s.parse())
                .transpose()?
                .unwrap_or(120)
        } else {
            120
        };
        let broker = match std::env::var("CREDENTIAL_BROKER_URL").as_deref() {
            Ok("") | Err(_) => None,
            Ok(url) => {
                let url: reqwest::Url = url.parse().context("CREDENTIAL_BROKER_URL is invalid")?;
                ensure!(
                    matches!(url.scheme(), "http" | "https"),
                    "CREDENTIAL_BROKER_URL must be an http(s) URL"
                );
                Some(url)
            }
        };
        Ok(Self {
            db,
            broker,
            pools_enabled,
            http: aicos_worker_execution::http_client()?,
            outbound: Arc::new(aicos_outbound::Transport::with_trust(
                &aicos_outbound::tls::Trust::standalone()?,
            )?),
            ollama: std::env::var("OLLAMA_URL")
                .unwrap_or_else(|_| "http://127.0.0.1:11434".into())
                .parse()?,
            loopback_models,
            loopback_integrations,
            model_timeout: Duration::from_millis(model_timeout),
            pickup_seconds,
            key: key.into_bytes().into(),
            secrets: credentials::keyring()?,
        })
    }
    pub(crate) fn envelope(&self, token: &str) -> Result<WorkEnvelope, ActivityError> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as f64;
        aicos_api_core::envelope::verify(token, &self.key, now)
            .map_err(|e| rejected("EnvelopeRejected", format!("work envelope rejected: {e}")))
    }
    pub(crate) async fn transaction(&self, scope: &WorkEnvelope) -> Result<Tx, sqlx::Error> {
        let mut tx = self.db.begin().await?;
        sqlx::query("SELECT set_config('app.tenant_id',$1,true),set_config('app.run_id',$2,true),set_config('app.spend_ledger','1',true)").bind(&scope.tenant_id).bind(&scope.run_id).execute(&mut *tx).await?;
        Ok(tx)
    }
    pub(crate) async fn close_holds(
        &self,
        scope: &WorkEnvelope,
        note: &str,
    ) -> Result<(), sqlx::Error> {
        let mut tx = self.transaction(scope).await?;
        sqlx::query("SELECT auth.model_spend_close_run($1)")
            .bind(note)
            .execute(&mut *tx)
            .await?;
        tx.commit().await
    }
}

#[activities]
impl RunActivities {
    #[activity(name = "runTool")]
    pub async fn run_tool(
        self: Arc<Self>,
        ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.execute_tool(&ctx, input).await
    }
    #[activity(name = "poolToolRecord")]
    pub async fn pool_tool_record(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.record_tool(input).await
    }
    #[activity(name = "poolJob")]
    pub async fn pool_job(
        self: Arc<Self>,
        ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.job(ctx, input).await
    }

    #[activity(name = "poolWorkspacePlan")]
    pub async fn pool_workspace_plan(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.workspace_plan(input).await
    }
    #[activity(name = "poolWorkspacePrepared")]
    pub async fn pool_workspace_prepared(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.workspace_prepared(input).await
    }
    #[activity(name = "poolStepPlan")]
    pub async fn pool_step_plan(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.pool_model_plan(input).await
    }
    #[activity(name = "poolStepRecord")]
    pub async fn pool_step_record(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.pool_model_record(input).await
    }
    #[activity(name = "publishChanges")]
    pub async fn publish_changes(
        self: Arc<Self>,
        ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.publish(&ctx, input).await
    }
    #[activity(name = "poolPublishPlan")]
    pub async fn pool_publish_plan(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.publish_plan(input).await
    }
    #[activity(name = "poolPublishRecord")]
    pub async fn pool_publish_record(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.publish_record(input).await
    }
    #[activity(name = "prepareWorkspace")]
    pub async fn prepare_workspace(
        self: Arc<Self>,
        ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.prepare(&ctx, input).await
    }
    #[activity(name = "poolRecoveryPlan")]
    pub async fn pool_recovery_plan(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.recovery(input).await
    }
    #[activity(name = "sessionTurn")]
    pub async fn session_turn_activity(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.session_turn(input).await
    }
    #[activity(name = "sessionGate")]
    pub async fn session_gate_activity(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.session_gate(input).await
    }
    #[activity(name = "sessionQuestion")]
    pub async fn session_question_activity(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.session_question(input).await
    }
    #[activity(name = "sessionDecision")]
    pub async fn session_decision_activity(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.session_decision(input).await
    }
    #[activity(name = "sessionAnswer")]
    pub async fn session_answer_activity(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.session_answer(input).await
    }
    #[activity(name = "sessionInterjections")]
    pub async fn session_interjections_activity(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.session_interjections(input).await
    }
    #[activity(name = "sessionAcknowledge")]
    pub async fn session_acknowledge_activity(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.session_acknowledge(input).await
    }
    #[activity(name = "finishRun")]
    pub async fn finish_run(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: Value,
    ) -> Result<(), ActivityError> {
        self.finish(input).await
    }
}

#[derive(Clone)]
pub struct ModelActivities(pub RunActivities);

#[activities]
impl ModelActivities {
    #[activity(name = "startRun")]
    pub async fn start_run(
        self: Arc<Self>,
        _ctx: ActivityContext,
        token: String,
    ) -> Result<Value, ActivityError> {
        self.0.begin_run(&token).await
    }
    #[activity(name = "modelStep")]
    pub async fn model_step(
        self: Arc<Self>,
        ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        self.0.model(ctx, input).await
    }
}

/// Serves only `startRun`, on [`start_queue`]. `ModelActivities` keeps `startRun` for activities
/// that workflows started before the split already scheduled on the model queue.
#[derive(Clone)]
pub struct StartActivities(pub RunActivities);

#[activities]
impl StartActivities {
    #[activity(name = "startRun")]
    pub async fn start_run(
        self: Arc<Self>,
        _ctx: ActivityContext,
        token: String,
    ) -> Result<Value, ActivityError> {
        self.0.begin_run(&token).await
    }
}
