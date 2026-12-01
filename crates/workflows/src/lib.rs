//! Deterministic hosted Temporal workflows and their native activities.
mod agent;
#[path = "activities/mod.rs"]
pub mod hosted;
pub mod planning_activities;
pub mod relay;
pub use agent::AgentRun;
pub use aicos_temporal as connection;
use planning_activities::PlanningActivities;
use std::time::Duration;
use temporalio_common::{RetryPolicy, data_converters::MultiArgs2, error::ActivityExecutionError};
use temporalio_macros::{workflow, workflow_methods};
use temporalio_sdk::{ActivityOptions, WorkflowContext, WorkflowResult};

fn once(queue: &str, seconds: f64) -> ActivityOptions {
    ActivityOptions::with_start_to_close_timeout(Duration::from_secs(seconds as u64))
        .task_queue(planning_activities::queue(queue))
        .retry_policy(RetryPolicy::builder().maximum_attempts(1).build())
        .build()
}

fn record(queue: &str, missing: &str) -> ActivityOptions {
    ActivityOptions::with_start_to_close_timeout(Duration::from_secs(60))
        .task_queue(planning_activities::queue(queue))
        .retry_policy(
            RetryPolicy::builder()
                .initial_interval(Duration::from_secs(1))
                .maximum_attempts(5)
                .non_retryable_error_types(["EnvelopeRejected", missing])
                .build(),
        )
        .build()
}

fn cause(error: ActivityExecutionError) -> String {
    error
        .failure()
        .map(|f| f.cause.as_deref().unwrap_or(f).message.clone())
        .unwrap_or_else(|| error.to_string())
}

#[workflow]
#[derive(Default)]
pub struct PlanDraft;

#[workflow_methods]
impl PlanDraft {
    #[run(name = "planDraft")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        args: MultiArgs2<String, f64>,
    ) -> WorkflowResult<String> {
        let MultiArgs2(token, max_duration_seconds) = args;
        match ctx
            .execute_activity(
                PlanningActivities::plan,
                token.clone(),
                once(
                    ctx.task_queue(),
                    (max_duration_seconds.ceil() + 60.0).max(60.0),
                ),
            )
            .await
        {
            Ok(outcome) => Ok(outcome),
            Err(error) => Ok(ctx
                .execute_activity(
                    PlanningActivities::fail_plan,
                    MultiArgs2(token, cause(error)),
                    record(ctx.task_queue(), "RunNotFound"),
                )
                .await?),
        }
    }
}

#[workflow]
#[derive(Default)]
pub struct BaselineCheck;

#[workflow_methods]
impl BaselineCheck {
    #[run(name = "baselineCheck")]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        args: MultiArgs2<String, f64>,
    ) -> WorkflowResult<String> {
        let MultiArgs2(token, timeout_seconds) = args;
        match ctx
            .execute_activity(
                PlanningActivities::baseline,
                token.clone(),
                once(ctx.task_queue(), timeout_seconds.ceil().max(60.0) + 420.0),
            )
            .await
        {
            Ok(outcome) => Ok(outcome),
            Err(error) => Ok(ctx
                .execute_activity(
                    PlanningActivities::fail_baseline,
                    MultiArgs2(token, cause(error)),
                    record(ctx.task_queue(), "CheckNotFound"),
                )
                .await?),
        }
    }
}
