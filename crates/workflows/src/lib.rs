//! Workflows whose activities are served by the existing planning and baseline activity workers.
pub use aicos_temporal as connection;
use std::time::Duration;
use temporalio_common::{RetryPolicy, data_converters::MultiArgs2, error::ActivityExecutionError};
use temporalio_macros::{activity_definitions, workflow, workflow_methods};
use temporalio_sdk::{ActivityOptions, WorkflowContext, WorkflowResult, activities::ActivityError};

struct Activities;

#[activity_definitions]
impl Activities {
    #[activity(name = "generatePlanDraft")]
    fn plan(_token: String) -> Result<String, ActivityError> {
        unimplemented!()
    }
    #[activity(name = "failPlanDraft")]
    fn fail_plan(_token: String, _cause: String) -> Result<String, ActivityError> {
        unimplemented!()
    }
    #[activity(name = "runBaselineCheck")]
    fn baseline(_token: String) -> Result<String, ActivityError> {
        unimplemented!()
    }
    #[activity(name = "failBaselineCheck")]
    fn fail_baseline(_token: String, _cause: String) -> Result<String, ActivityError> {
        unimplemented!()
    }
}

fn once(seconds: f64) -> ActivityOptions {
    ActivityOptions::with_start_to_close_timeout(Duration::from_secs(seconds as u64))
        .retry_policy(RetryPolicy::builder().maximum_attempts(1).build())
        .build()
}

fn record(missing: &str) -> ActivityOptions {
    ActivityOptions::with_start_to_close_timeout(Duration::from_secs(60))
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
                Activities::plan,
                token.clone(),
                once((max_duration_seconds.ceil() + 60.0).max(60.0)),
            )
            .await
        {
            Ok(outcome) => Ok(outcome),
            Err(error) => Ok(ctx
                .execute_activity(
                    Activities::fail_plan,
                    MultiArgs2(token, cause(error)),
                    record("RunNotFound"),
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
                Activities::baseline,
                token.clone(),
                once(timeout_seconds.ceil().max(60.0) + 420.0),
            )
            .await
        {
            Ok(outcome) => Ok(outcome),
            Err(error) => Ok(ctx
                .execute_activity(
                    Activities::fail_baseline,
                    MultiArgs2(token, cause(error)),
                    record("CheckNotFound"),
                )
                .await?),
        }
    }
}
