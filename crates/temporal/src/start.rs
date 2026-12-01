use super::{ExecutionService, connect};
use std::time::Duration;
use temporalio_client::{
    UntypedWorkflow, WorkflowIdReusePolicy, WorkflowStartOptions,
    errors::{WorkflowInteractionError, WorkflowStartError},
    tonic::Code,
};
use temporalio_common::data_converters::{PayloadConverter, RawValue};

pub enum StartFailure {
    Unreachable,
    Refused,
    Ambiguous(String),
}

impl ExecutionService {
    /// A client-side deadline after a start request can mean Temporal accepted it.
    /// Retrying with the same workflow id and REJECT_DUPLICATE is safe in that case.
    pub async fn start_run(
        &self,
        workflow: &str,
        ledger: bool,
        token: &str,
        timeout: Duration,
    ) -> Result<(), StartFailure> {
        let queue = if ledger { &self.queue } else { &self.base };
        let input = RawValue::from_value(&token.to_owned(), &PayloadConverter::default());
        self.start("agentRun", workflow, queue, input, timeout)
            .await
    }

    pub async fn start_baseline(
        &self,
        workflow: &str,
        token: &str,
        seconds: u32,
    ) -> Result<(), StartFailure> {
        let input = timed_input(token, seconds);
        self.start(
            "baselineCheck",
            workflow,
            self.planning.as_deref().unwrap_or(&self.queue),
            input,
            Duration::from_secs(u64::from(seconds) + 900),
        )
        .await
    }

    pub async fn start_plan(
        &self,
        workflow: &str,
        ledger: bool,
        token: &str,
        seconds: u32,
    ) -> Result<(), StartFailure> {
        let queue = if ledger {
            self.planning.as_deref().unwrap_or(&self.queue)
        } else {
            &self.base
        };
        self.start(
            "planDraft",
            workflow,
            queue,
            timed_input(token, seconds),
            Duration::from_secs(u64::from(seconds) + 600),
        )
        .await
    }

    async fn start(
        &self,
        kind: &str,
        workflow: &str,
        queue: &str,
        input: RawValue,
        timeout: Duration,
    ) -> Result<(), StartFailure> {
        let client = tokio::time::timeout(
            Duration::from_secs(10),
            self.client.get_or_try_init(connect),
        )
        .await
        .map_err(|_| StartFailure::Unreachable)?
        .map_err(|_| StartFailure::Unreachable)?;
        let options = WorkflowStartOptions::new(queue, workflow)
            .id_reuse_policy(WorkflowIdReusePolicy::RejectDuplicate)
            .execution_timeout(timeout)
            .build();
        let start = client.start_workflow(UntypedWorkflow::new(kind), input, options);
        match tokio::time::timeout(Duration::from_secs(10), start).await {
            Ok(Ok(_)) | Ok(Err(WorkflowStartError::AlreadyStarted { .. })) => Ok(()),
            Ok(Err(WorkflowStartError::Rpc(s)))
                if matches!(
                    s.code(),
                    Code::InvalidArgument
                        | Code::NotFound
                        | Code::PermissionDenied
                        | Code::FailedPrecondition
                ) =>
            {
                Err(StartFailure::Refused)
            }
            Ok(Err(WorkflowStartError::Rpc(s))) => Err(StartFailure::Ambiguous(format!(
                "Execution service: {}",
                s.code()
            ))),
            Ok(Err(_)) => Err(StartFailure::Ambiguous(
                "The workflow start could not be confirmed.".into(),
            )),
            Err(_) => Err(StartFailure::Ambiguous(
                "The workflow start timed out.".into(),
            )),
        }
    }

    pub async fn workflow_exists(&self, workflow: &str) -> anyhow::Result<bool> {
        Ok(self.describe_workflow(workflow).await?.is_some())
    }

    pub async fn describe_workflow(
        &self,
        workflow: &str,
    ) -> anyhow::Result<Option<(&'static str, Option<std::time::SystemTime>)>> {
        tokio::time::timeout(Duration::from_secs(10), async {
            let client = self.client.get_or_try_init(connect).await?;
            match client
                .get_workflow_handle::<UntypedWorkflow>(workflow)
                .describe(Default::default())
                .await
            {
                Ok(description) => {
                    use temporalio_client::WorkflowExecutionStatus::*;
                    let status = match description.status() {
                        Running => "RUNNING",
                        Completed => "COMPLETED",
                        Failed => "FAILED",
                        Canceled => "CANCELLED",
                        Terminated => "TERMINATED",
                        TimedOut => "TIMED_OUT",
                        ContinuedAsNew => "CONTINUED_AS_NEW",
                        Paused => "PAUSED",
                        Unspecified => "UNSPECIFIED",
                        _ => "UNKNOWN",
                    };
                    Ok(Some((status, description.close_time())))
                }
                Err(WorkflowInteractionError::NotFound(s)) if super::workflow_missing(&s) => {
                    Ok(None)
                }
                Err(e) => Err(e.into()),
            }
        })
        .await?
    }
}

fn timed_input(token: &str, seconds: u32) -> RawValue {
    let converter = PayloadConverter::default();
    let mut input = RawValue::from_value(&token.to_owned(), &converter);
    input
        .payloads
        .extend(RawValue::from_value(&seconds, &converter).payloads);
    input
}
