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
        let client = tokio::time::timeout(
            Duration::from_secs(10),
            self.client.get_or_try_init(connect),
        )
        .await
        .map_err(|_| StartFailure::Unreachable)?
        .map_err(|_| StartFailure::Unreachable)?;
        let queue = if ledger { &self.queue } else { &self.base };
        let options = WorkflowStartOptions::new(queue, workflow)
            .id_reuse_policy(WorkflowIdReusePolicy::RejectDuplicate)
            .execution_timeout(timeout)
            .build();
        let start = client.start_workflow(
            UntypedWorkflow::new("agentRun"),
            RawValue::from_value(&token.to_owned(), &PayloadConverter::default()),
            options,
        );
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
        tokio::time::timeout(Duration::from_secs(10), async {
            let client = self.client.get_or_try_init(connect).await?;
            match client
                .get_workflow_handle::<UntypedWorkflow>(workflow)
                .describe(Default::default())
                .await
            {
                Ok(_) => Ok(true),
                Err(WorkflowInteractionError::NotFound(s)) if super::workflow_missing(&s) => {
                    Ok(false)
                }
                Err(e) => Err(e.into()),
            }
        })
        .await?
    }
}
