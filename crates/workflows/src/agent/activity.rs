use super::AgentRun;
use serde_json::{Value, json};
use std::time::Duration;
use temporalio_common::protos::temporal::api::failure::v1::failure::FailureInfo;
use temporalio_common::{
    ActivityDefinition, RetryPolicy, data_converters::RawValue, error::ActivityExecutionError,
};
use temporalio_sdk::{ActivityOptions, WorkflowContext};
use temporalio_workflow::WorkflowCancellationToken;

struct Remote(&'static str);
impl ActivityDefinition for Remote {
    type Input = Value;
    type Output = RawValue;
    fn name(&self) -> &str {
        self.0
    }
}

const STORE_ERRORS: &[&str] = &[
    "EnvelopeRejected",
    "RunNotFound",
    "ModelRouteUnavailable",
    "RepositoryNotReady",
    "SecretUnavailable",
    "ProviderError",
];
const MODEL_ERRORS: &[&str] = &[
    "PermanentModelError",
    "EnvelopeRejected",
    "RunNotFound",
    "ModelRouteUnavailable",
];
const POOL_ERRORS: &[&str] = &[
    "PoolInputInvalid",
    "PoolTenantMismatch",
    "SecretUnavailable",
    "ProviderError",
    "RepositoryNotReady",
    "PoolOffline",
    "PoolJobExpired",
    "PoolJobCancelled",
    "PoolJobTooLarge",
    "PoolUnavailable",
    "EnvelopeRejected",
    "RunNotFound",
];

#[derive(Debug)]
pub(super) struct Failure {
    pub kind: String,
    pub message: String,
    pub cancelled: bool,
    pub info: Option<Box<Value>>,
}
impl Failure {
    pub fn reason(&self) -> String {
        if self.kind.is_empty() {
            self.message.clone()
        } else {
            format!("{}: {}", self.kind, self.message)
        }
    }
    pub fn new(kind: &str, message: String) -> Self {
        Self {
            kind: kind.into(),
            message,
            cancelled: false,
            info: None,
        }
    }
}
impl From<ActivityExecutionError> for Failure {
    fn from(e: ActivityExecutionError) -> Self {
        let cancelled = matches!(e, ActivityExecutionError::Cancelled(_));
        let f = e.failure().map(|f| f.cause.as_deref().unwrap_or(f));
        let kind = f
            .and_then(|f| match &f.failure_info {
                Some(FailureInfo::ApplicationFailureInfo(a)) => Some(a.r#type.clone()),
                _ => None,
            })
            .unwrap_or_default();
        Self {
            kind,
            message: f
                .map(|v| v.message.clone())
                .unwrap_or_else(|| e.to_string()),
            cancelled,
            info: None,
        }
    }
}

/// Patch marker: workflows that record it schedule `startRun` on the start queue; histories
/// without it replay with `startRun` on the model queue, as they were recorded (ADR-0221 addendum).
pub(super) const START_QUEUE: &str = "start-run-queue-v1";

/// Schedules `startRun`, on its own queue for workflows started after the split.
pub(super) async fn start(ctx: &WorkflowContext<AgentRun>, token: &str) -> Result<Value, Failure> {
    let queue = if ctx.patched(START_QUEUE) {
        crate::hosted::start_queue(ctx.task_queue())
    } else {
        crate::hosted::model::queue(ctx.task_queue())
    };
    call_on(ctx, "startRun", json!(token), Some(queue)).await
}

pub(super) async fn call(
    ctx: &WorkflowContext<AgentRun>,
    name: &'static str,
    input: Value,
) -> Result<Value, Failure> {
    call_on(ctx, name, input, None).await
}

async fn call_on(
    ctx: &WorkflowContext<AgentRun>,
    name: &'static str,
    input: Value,
    queue: Option<String>,
) -> Result<Value, Failure> {
    let (timeout, heartbeat, initial, attempts, errors) = match name {
        "modelStep" => (180, Some(20), 2, 3, MODEL_ERRORS),
        "prepareWorkspace" | "publishChanges" => (360, None, 5, 4, STORE_ERRORS),
        "poolJob" if input["kind"] == "model_step" => (600, Some(30), 2, 2, POOL_ERRORS),
        "poolJob" => (900, Some(30), 2, 4, POOL_ERRORS),
        _ => (180, None, 1, 6, STORE_ERRORS),
    };
    let options = ActivityOptions::with_start_to_close_timeout(Duration::from_secs(timeout))
        .maybe_task_queue(queue.or(match name {
            "prepareWorkspace" | "publishChanges" | "runTool" => {
                Some(crate::hosted::repository_queue(ctx.task_queue()))
            }
            "modelStep" => Some(crate::hosted::model::queue(ctx.task_queue())),
            "finishRun"
            | "poolJob"
            | "poolWorkspacePlan"
            | "poolWorkspacePrepared"
            | "poolStepPlan"
            | "poolStepRecord"
            | "poolToolRecord"
            | "poolPublishPlan"
            | "poolPublishRecord"
            | "poolRecoveryPlan"
            | "sessionTurn"
            | "sessionGate"
            | "sessionQuestion"
            | "sessionDecision"
            | "sessionAnswer"
            | "sessionInterjections"
            | "sessionAcknowledge" => Some(crate::hosted::activity_queue(ctx.task_queue())),
            _ => None,
        }))
        .maybe_heartbeat_timeout(heartbeat.map(Duration::from_secs))
        .maybe_cancellation_token((name == "finishRun").then(WorkflowCancellationToken::new))
        .retry_policy(
            RetryPolicy::builder()
                .initial_interval(Duration::from_secs(initial))
                .backoff_coefficient(2.0)
                .maximum_attempts(attempts)
                .non_retryable_error_types(errors.iter().copied())
                .build(),
        )
        .build();
    let value = ctx.execute_activity(Remote(name), input, options).await?;
    match value.payloads.first() {
        None => Ok(Value::Null),
        Some(payload) if payload.data.is_empty() => Ok(Value::Null),
        Some(payload) => serde_json::from_slice(&payload.data)
            .map_err(|e| Failure::new("InvalidActivityResult", e.to_string())),
    }
}
