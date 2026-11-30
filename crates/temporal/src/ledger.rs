use super::{connect, value};
use anyhow::{Result, ensure};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use temporalio_client::{Client, grpc::WorkflowService};
use temporalio_common::protos::temporal::api::{
    enums::v1::{TaskQueueKind, TaskQueueType},
    taskqueue::v1::TaskQueue,
    workflowservice::v1::DescribeTaskQueueRequest,
};
use tokio::sync::{Mutex, OnceCell};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WorkerState {
    Online,
    Offline,
    Unknown,
}

impl WorkerState {
    pub fn name(self) -> &'static str {
        match self {
            Self::Online => "online",
            Self::Offline => "offline",
            Self::Unknown => "unknown",
        }
    }

    pub fn message(self) -> Option<&'static str> {
        match self {
            Self::Online => None,
            Self::Offline => Some(
                "No spend-ledger worker has been seen in the last 2 minutes. You can still queue this work: it waits in the queue and starts when a worker with the spend ledger is running. It is never handed to an older worker.",
            ),
            Self::Unknown => Some(
                "Worker availability is unknown: the execution service could not be asked. You can still queue this work; it starts when a worker with the spend ledger is running.",
            ),
        }
    }
}

pub struct LedgerWorkers {
    queue: String,
    client: OnceCell<Client>,
    cached: Mutex<Option<(Instant, WorkerState)>>,
}

impl LedgerWorkers {
    pub fn from_env() -> Result<Self> {
        let base = value("TEMPORAL_TASK_QUEUE").unwrap_or_else(|| "agent-runs".to_owned());
        let queue = value("TEMPORAL_LEDGER_TASK_QUEUE")
            .map(|q| q.trim().to_owned())
            .filter(|q| !q.is_empty())
            .unwrap_or_else(|| format!("{base}-ledger-v1"));
        ensure!(
            queue != base,
            "the spend-ledger task queue must differ from the base task queue"
        );
        if let Some(planning) = value("TEMPORAL_PLANNING_TASK_QUEUE") {
            ensure!(
                planning.trim() != base && planning.trim() != queue,
                "the native planning queue must differ from the base and spend-ledger queues"
            );
        }
        Ok(Self {
            queue,
            client: OnceCell::new(),
            cached: Mutex::new(None),
        })
    }

    async fn describe(&self) -> Result<WorkerState> {
        let mut client = self.client.get_or_try_init(connect).await?.clone();
        let request = DescribeTaskQueueRequest {
            namespace: client.options().namespace.clone(),
            task_queue: Some(TaskQueue {
                name: self.queue.clone(),
                kind: TaskQueueKind::Normal as i32,
                ..Default::default()
            }),
            task_queue_type: TaskQueueType::Workflow as i32,
            ..Default::default()
        };
        let reply = client
            .describe_task_queue(temporalio_client::tonic::Request::new(request))
            .await?
            .into_inner();
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as i128;
        let online = reply
            .pollers
            .iter()
            .filter_map(|p| p.last_access_time.as_ref())
            .any(|t| i128::from(t.seconds) * 1000 >= now - 120_000);
        Ok(if online {
            WorkerState::Online
        } else {
            WorkerState::Offline
        })
    }

    pub async fn state(&self) -> WorkerState {
        let mut cached = self.cached.lock().await;
        if let Some((at, state)) = *cached
            && at.elapsed() < Duration::from_secs(10)
        {
            return state;
        }
        let state = match tokio::time::timeout(Duration::from_secs(10), self.describe()).await {
            Ok(Ok(state)) => state,
            _ => {
                eprintln!("spend-ledger task queue could not be described");
                WorkerState::Unknown
            }
        };
        *cached = Some((Instant::now(), state));
        state
    }
}
