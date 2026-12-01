use anyhow::{Context, Result, bail, ensure};
use prost::Message;
use std::{env, ffi::OsString, os::unix::process::CommandExt, path::PathBuf, process::Command};
use temporalio_client::{
    grpc::WorkflowService,
    tonic::{Code, Request},
};
use temporalio_common::protos::temporal::api::{
    common::v1::WorkflowExecution,
    history::v1::History,
    workflowservice::v1::{DescribeWorkflowExecutionRequest, GetWorkflowExecutionHistoryRequest},
};

pub struct Read {
    pub id: String,
    pub run: Option<String>,
    pub limit: usize,
    pub out: Option<PathBuf>,
}
impl Read {
    pub fn parse(args: &[OsString]) -> Result<Self> {
        let mut args = args
            .iter()
            .filter_map(|s| s.to_str())
            .filter(|s| *s != "--");
        let id = args
            .next()
            .filter(|s| !s.is_empty() && !s.starts_with("--"))
            .context("replay requires a workflow id")?
            .to_owned();
        let mut input = Self {
            id,
            run: None,
            limit: 4 * 1024 * 1024,
            out: None,
        };
        while let Some(arg) = args.next() {
            let value = args.next().context("missing replay option value")?;
            match arg {
                "--run-id" => input.run = Some(value.into()),
                "--out" => input.out = Some(value.into()),
                "--limit-mib" => {
                    let size = value.parse::<f64>()? * 1024. * 1024.;
                    ensure!(
                        size.is_finite() && size >= 1. && size <= usize::MAX as f64,
                        "invalid history read limit"
                    );
                    input.limit = size.floor() as usize;
                }
                _ => bail!("unknown replay option {arg}"),
            }
        }
        Ok(input)
    }

    // The SDK takes its transport receive ceiling from the process environment before connecting.
    pub fn configure(&self) -> Result<()> {
        let size = self.limit.to_string();
        if env::var("TEMPORAL_MAX_INCOMING_GRPC_BYTES").as_deref() != Ok(&size) {
            return Err(Command::new(env::current_exe()?)
                .args(env::args_os().skip(1))
                .env("TEMPORAL_MAX_INCOMING_GRPC_BYTES", size)
                .exec()
                .into());
        }
        Ok(())
    }

    pub async fn history(&self) -> Result<(History, String, usize, usize, bool)> {
        let mut client = aicos_temporal::connect().await?;
        let namespace = client.options().namespace.clone();
        let mut execution = WorkflowExecution {
            workflow_id: self.id.clone(),
            run_id: self.run.clone().unwrap_or_default(),
        };
        let who = format!("workflow {} in namespace {namespace}", self.id);
        let description = client
            .describe_workflow_execution(Request::new(DescribeWorkflowExecutionRequest {
                namespace: namespace.clone(),
                execution: Some(execution.clone()),
            }))
            .await
            .map_err(|e| {
                if e.code() == Code::NotFound {
                    anyhow::anyhow!(
                        "history_not_found: {who} does not exist (or is no longer retained)"
                    )
                } else {
                    anyhow::anyhow!("history_read_failed: {who} describe failed: {e}")
                }
            })?
            .into_inner();
        let info = description
            .workflow_execution_info
            .context("describe returned no execution")?;
        let run_id = info
            .execution
            .context("describe returned no workflow identity")?
            .run_id;
        ensure!(
            !run_id.is_empty() && self.run.as_ref().is_none_or(|r| r == &run_id),
            "history_read_failed: {who} describe returned a different run"
        );
        execution.run_id = run_id.clone();
        let closed = info.status != 1;
        let mut history = History::default();
        let (mut token, mut size, mut pages, mut smaller) = (Vec::new(), 256i32, 0, 0);
        loop {
            let mut failures = 0;
            let page = loop {
                let request = GetWorkflowExecutionHistoryRequest {
                    namespace: namespace.clone(),
                    execution: Some(execution.clone()),
                    maximum_page_size: size,
                    next_page_token: token.clone(),
                    ..Default::default()
                };
                match client
                    .get_workflow_execution_history(Request::new(request))
                    .await
                {
                    Ok(v) if v.get_ref().encoded_len() <= self.limit => break v.into_inner(),
                    Ok(_) => (),
                    Err(e)
                        if matches!(e.code(), Code::OutOfRange | Code::ResourceExhausted)
                            && ["larger", "length", "size", "limit"]
                                .iter()
                                .any(|k| e.message().to_lowercase().contains(k)) =>
                    {}
                    Err(e) if e.code() == Code::NotFound => bail!(
                        "history_read_failed: {who} run {run_id} page after event {} not found",
                        history.events.len()
                    ),
                    Err(e) => {
                        failures += 1;
                        if failures >= 3 {
                            bail!(
                                "history_read_failed: {who} run {run_id} page after event {} failed {failures} times: {e}",
                                history.events.len()
                            );
                        }
                        continue;
                    }
                }
                if size == 1 {
                    bail!(
                        "history_event_too_large: {who} run {run_id} batch beginning at event {} exceeds the {} byte read ceiling",
                        history.events.len() + 1,
                        self.limit
                    );
                }
                size = (size / 2).max(1);
                smaller += 1;
                failures = 0;
            };
            pages += 1;
            let batch = page.history.map(|h| h.events).unwrap_or_default();
            ensure!(
                !batch.is_empty() || page.next_page_token.is_empty(),
                "history_read_failed: {who} an empty page named a next page"
            );
            for event in batch {
                ensure!(
                    event.event_id == history.events.len() as i64 + 1,
                    "history_read_failed: {who} event {} arrived where {} was expected",
                    event.event_id,
                    history.events.len() + 1
                );
                history.events.push(event);
            }
            if page.next_page_token.is_empty() {
                break;
            }
            token = page.next_page_token;
            size = (size * 2).min(256);
        }
        ensure!(
            history.events.first().is_some_and(|e| e.event_type == 1),
            "history_read_failed: {who} missing workflow start"
        );
        if closed {
            ensure!(
                history
                    .events
                    .last()
                    .is_some_and(|e| matches!(e.event_type, 2 | 3 | 4 | 21 | 27 | 28))
                    && history.events.len() as i64 == info.history_length,
                "history_read_failed: {who} closed history is incomplete"
            );
        } else {
            ensure!(
                history.events.len() as i64 >= info.history_length,
                "history_read_failed: {who} execution history is shorter than its description"
            );
        }
        Ok((history, run_id, pages, smaller, closed))
    }
}
