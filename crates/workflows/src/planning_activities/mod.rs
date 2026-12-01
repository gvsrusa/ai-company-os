//! Signed planning and baseline activities. Plans hold no tools and all writes use run RLS.
mod baseline;
mod baseline_pool;
mod plan;
pub(super) mod plan_output;
mod plan_pool;
pub(crate) mod pool_response;
use crate::hosted::{RunActivities, Tx, rejected};
use aicos_api_core::envelope::WorkEnvelope;
use serde_json::Value;
use std::sync::Arc;
use temporalio_macros::activities;
use temporalio_sdk::activities::{ActivityContext, ActivityError};

pub fn queue(workflow_queue: &str) -> String {
    format!("{workflow_queue}-planning-activities-v1")
}

#[derive(Clone)]
pub struct PlanningActivities {
    host: RunActivities,
    http: reqwest::Client,
    ollama: reqwest::Url,
    allow_loopback: bool,
}
impl PlanningActivities {
    pub async fn from_env() -> anyhow::Result<Self> {
        Self::from_hosted(RunActivities::from_env().await?)
    }
    pub fn from_hosted(host: RunActivities) -> anyhow::Result<Self> {
        let local = matches!(
            std::env::var("NODE_ENV").as_deref(),
            Ok("development" | "test")
        );
        let allow_loopback = match std::env::var("ALLOW_LOOPBACK_MODEL_ENDPOINTS").as_deref() {
            Ok("true") => true,
            Ok("false") => false,
            Err(std::env::VarError::NotPresent) | Ok("") => local,
            _ => anyhow::bail!("ALLOW_LOOPBACK_MODEL_ENDPOINTS must be true or false"),
        };
        let ollama = std::env::var("OLLAMA_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:11434".into())
            .parse()?;
        Ok(Self {
            host,
            http: aicos_worker_execution::http_client()?,
            ollama,
            allow_loopback,
        })
    }
}
fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
#[activities]
impl PlanningActivities {
    #[activity(name = "runBaselineCheck")]
    pub async fn baseline(
        self: Arc<Self>,
        ctx: ActivityContext,
        token: String,
    ) -> Result<String, ActivityError> {
        let scope = self.host.envelope(&token)?;
        baseline::run(&self, &ctx, &scope).await
    }
    #[activity(name = "failBaselineCheck")]
    pub async fn fail_baseline(
        self: Arc<Self>,
        _ctx: ActivityContext,
        token: String,
        cause: String,
    ) -> Result<String, ActivityError> {
        let scope = self.host.envelope(&token)?;
        baseline::fail(&self, &scope, &cause).await
    }
    #[activity(name = "generatePlanDraft")]
    pub async fn plan(
        self: Arc<Self>,
        ctx: ActivityContext,
        token: String,
    ) -> Result<String, ActivityError> {
        let scope = self.host.envelope(&token)?;
        plan::run(&self, &ctx, &scope).await
    }
    #[activity(name = "failPlanDraft")]
    pub async fn fail_plan(
        self: Arc<Self>,
        _ctx: ActivityContext,
        token: String,
        cause: String,
    ) -> Result<String, ActivityError> {
        let scope = self.host.envelope(&token)?;
        plan::fail(&self, &scope, &cause).await
    }
}
