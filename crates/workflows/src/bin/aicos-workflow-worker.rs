use aicos_workflows::connection::{connect, value};
use aicos_workflows::{BaselineCheck, PlanDraft};
use anyhow::{Context, Result, ensure};
use std::env;
use temporalio_sdk::{Runtime, Worker, WorkerOptions};

#[tokio::main]
async fn main() -> Result<()> {
    let queue = env::args()
        .nth(1)
        .or_else(|| value("TEMPORAL_PLANNING_TASK_QUEUE"))
        .filter(|s| !s.is_empty())
        .context("usage: aicos-workflow-worker DEDICATED_TASK_QUEUE")?;
    let base_queue = value("TEMPORAL_TASK_QUEUE").unwrap_or_else(|| "agent-runs".into());
    let ledger_queue = value("TEMPORAL_LEDGER_TASK_QUEUE")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{base_queue}-ledger-v1"));
    ensure!(
        queue != base_queue && queue != ledger_queue,
        "the workflow worker requires a dedicated planning queue"
    );
    let runtime = Runtime::from_current_tokio(Default::default())?;
    let client = connect().await?;
    let options = WorkerOptions::new(queue)
        .register_workflow::<PlanDraft>()?
        .register_workflow::<BaselineCheck>()?
        .build();
    let worker = Worker::new(&runtime, client, options)?;
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    println!("workflow worker ready");
    worker
        .run_until(async {
            tokio::select! { _ = tokio::signal::ctrl_c() => (), _ = term.recv() => () }
        })
        .await?;
    Ok(())
}
