use aicos_workflows::{
    AgentRun, BaselineCheck, PlanDraft,
    connection::{connect, value},
};
use anyhow::{Context, Result, ensure};
use futures::stream::{FuturesUnordered, StreamExt};
use std::env;
use temporalio_sdk::{Runtime, Worker, WorkerOptions};
use tokio::sync::watch;

#[tokio::main]
async fn main() -> Result<()> {
    let arg = env::args().nth(1);
    let hosted = arg.as_deref() == Some("--hosted");
    let base = value("TEMPORAL_TASK_QUEUE").unwrap_or_else(|| "agent-runs".into());
    let ledger = value("TEMPORAL_LEDGER_TASK_QUEUE")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{base}-ledger-v1"));
    let planning = if hosted {
        value("TEMPORAL_PLANNING_TASK_QUEUE")
    } else {
        arg.or_else(|| value("TEMPORAL_PLANNING_TASK_QUEUE"))
    }
    .filter(|q| !q.is_empty());
    if let Some(q) = &planning {
        ensure!(
            q != &base && q != &ledger,
            "the workflow worker requires a dedicated planning queue"
        )
    }
    let mut queues = Vec::new();
    if hosted {
        ensure!(
            ledger != base,
            "the ledger queue must differ from the base queue"
        );
        queues.extend([base, ledger]);
    }
    if let Some(q) = planning {
        queues.push(q)
    }
    ensure!(
        !queues.is_empty(),
        "usage: aicos-workflow-worker DEDICATED_TASK_QUEUE | --hosted"
    );
    let runtime = Runtime::from_current_tokio(Default::default())?;
    let client = connect().await?;
    let fixture_workflows_only = env::var("NODE_ENV").as_deref() == Ok("test")
        && env::var("AICOS_TEST_WORKFLOWS_ONLY").as_deref() == Ok("true");
    let activities = if hosted || !fixture_workflows_only {
        Some(aicos_workflows::hosted::RunActivities::from_env().await?)
    } else {
        None
    };
    let planning_activities = activities
        .as_ref()
        .map(|host| {
            aicos_workflows::planning_activities::PlanningActivities::from_hosted(host.clone())
        })
        .transpose()?;
    let mut workers = Vec::new();
    for queue in queues {
        if let Some(activities) = &activities {
            let fixture_planner = env::var("NODE_ENV").as_deref() == Ok("test")
                && env::var("AICOS_TEST_SCRIPTED_PLANNING").as_deref() == Ok("true");
            if let Some(planning) = planning_activities.as_ref().filter(|_| !fixture_planner) {
                let options =
                    WorkerOptions::new(aicos_workflows::planning_activities::queue(&queue))
                        .register_activities(planning.clone())
                        .build();
                workers.push(Worker::new(&runtime, client.clone(), options)?);
            }
            let fixture_model = env::var("NODE_ENV").as_deref() == Ok("test")
                && env::var("AICOS_TEST_SCRIPTED_MODEL").as_deref() == Ok("true");
            if hosted && !fixture_model {
                let model_options =
                    WorkerOptions::new(aicos_workflows::hosted::model::queue(&queue))
                        .register_activities(aicos_workflows::hosted::ModelActivities(
                            activities.clone(),
                        ))
                        .build();
                workers.push(Worker::new(&runtime, client.clone(), model_options)?);
                // ADR-0221 addendum: run starts poll their own queue, never behind model steps.
                let start_options =
                    WorkerOptions::new(aicos_workflows::hosted::start_queue(&queue))
                        .register_activities(aicos_workflows::hosted::StartActivities(
                            activities.clone(),
                        ))
                        .build();
                workers.push(Worker::new(&runtime, client.clone(), start_options)?);
            }
            if hosted {
                let fixture_repo = env::var("NODE_ENV").as_deref() == Ok("test")
                    && env::var("AICOS_TEST_SCRIPTED_REPOSITORY").as_deref() == Ok("true");
                if !fixture_repo {
                    let options =
                        WorkerOptions::new(aicos_workflows::hosted::repository_queue(&queue))
                            .register_activities(activities.clone())
                            .build();
                    workers.push(Worker::new(&runtime, client.clone(), options)?);
                }
                let activity_queue = aicos_workflows::hosted::activity_queue(&queue);
                let options = WorkerOptions::new(activity_queue)
                    .register_activities(activities.clone())
                    .build();
                workers.push(Worker::new(&runtime, client.clone(), options)?);
            }
        }
        let mut options = WorkerOptions::new(queue)
            .register_workflow::<PlanDraft>()?
            .register_workflow::<BaselineCheck>()?;
        if hosted {
            options = options.register_workflow::<AgentRun>()?;
            if let Some(host) = &activities {
                // Activities scheduled before the Rust cutover keep their original queue.
                options = options
                    .register_activities(host.clone())
                    .register_activities(aicos_workflows::hosted::ModelActivities(host.clone()));
            }
        }
        if let Some(planning) = &planning_activities {
            options = options.register_activities(planning.clone());
        }
        workers.push(Worker::new(&runtime, client.clone(), options.build())?);
    }
    let (stop, rx) = watch::channel(false);
    let mut group = FuturesUnordered::new();
    for worker in workers {
        let mut rx = rx.clone();
        group.push(worker.run_until(async move {
            let _ = rx.wait_for(|requested| *requested).await;
        }));
    }
    let health = if hosted {
        let port = value("WORKER_HEALTH_PORT")
            .as_deref()
            .unwrap_or("4002")
            .parse::<u16>()?;
        ensure!(
            port > 0 || env::var("NODE_ENV").as_deref() == Ok("test"),
            "invalid WORKER_HEALTH_PORT"
        );
        Some(
            tokio::net::TcpListener::bind(("127.0.0.1", port))
                .await
                .context("worker health listener")?,
        )
    } else {
        None
    };
    let run_relay = hosted && value("RELAY_DATABASE_URL").is_some();
    if hosted
        && !run_relay
        && !matches!(env::var("NODE_ENV").as_deref(), Ok("test" | "development"))
    {
        anyhow::bail!("RELAY_DATABASE_URL is required when NODE_ENV is production or unset");
    }
    let mut auxiliaries = tokio::task::JoinSet::new();
    if let Some(listener) = health {
        let mut shutdown = rx.clone();
        auxiliaries.spawn(async move {
            let app = axum::Router::new().route(
                "/health/live",
                axum::routing::get(|| async { axum::Json(serde_json::json!({"status":"ok"})) }),
            );
            axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    let _ = shutdown.wait_for(|stop| *stop).await;
                })
                .await?;
            Ok::<(), anyhow::Error>(())
        });
    }
    if run_relay {
        auxiliaries.spawn(aicos_workflows::relay::run(rx.clone()));
    }
    let mut aux_result = Ok(());
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    println!("workflow worker ready");
    let mut failed = None;
    tokio::select! {
        _=tokio::signal::ctrl_c()=>(),
        _=term.recv()=>(),
        result=auxiliaries.join_next(),if !auxiliaries.is_empty()=>{
            aux_result=match result {Some(Ok(Err(e)))=>Err(e),Some(Err(e))=>Err(e.into()),_=>Err(anyhow::anyhow!("worker service exited unexpectedly"))};
        }
        result=group.next()=>{failed=Some(result.context("no workflow workers started")?);}
    }
    stop.send_replace(true);
    while let Some(result) = group.next().await {
        result?;
    }
    while let Some(result) = auxiliaries.join_next().await {
        result??;
    }
    aux_result?;
    if let Some(result) = failed {
        result?;
    }
    Ok(())
}
