//! Background recovery jobs run independently on every API instance. Database claims
//! serialize work across instances. Shutdown wakes idle polls and drains in-flight work.
use crate::{App, resources};
use anyhow::{Context, Result};
use std::time::Duration;
use tokio::{sync::watch, task::JoinSet};

#[derive(Clone, Copy, Debug)]
enum Job {
    PushDelivery,
    Reconciliation,
    TrackerSync,
    RunOutcomes,
    DeploymentStatus,
    PlanDrafts,
    RunDispatch,
    PlanDispatch,
    RunCancellation,
    MandateHandoffs,
    Monitor,
    Admission,
    Routines,
    MediaDisposal,
}

impl Job {
    fn schedule(self) -> Result<Option<(Duration, Option<usize>)>> {
        let schedule = match self {
            Self::PushDelivery => {
                let on = enabled("PUSH_SENDER")?;
                let interval = period("PUSH_POLL_MS", 5_000, 500, 600_000)?;
                on.then_some((interval, Some(50)))
            }
            Self::Reconciliation | Self::TrackerSync => {
                let (switch, interval) = match self {
                    Self::Reconciliation => ("RECONCILIATION_SCHEDULER", "RECONCILIATION_POLL_MS"),
                    _ => ("TRACKER_SYNC_SCHEDULER", "TRACKER_SYNC_POLL_MS"),
                };
                let enabled = enabled(switch)?;
                let period = period(interval, 60_000, 1_000, 3_600_000)?;
                enabled.then_some((period, None))
            }
            Self::DeploymentStatus => Some((Duration::from_secs(15), None)),
            Self::RunOutcomes | Self::PlanDrafts => Some((Duration::from_secs(60), Some(20))),
            Self::RunDispatch | Self::PlanDispatch => Some((Duration::from_secs(30), Some(20))),
            Self::RunCancellation => Some((Duration::from_secs(15), Some(20))),
            Self::MandateHandoffs => Some((
                period("MANDATE_HANDOFF_POLL_MS", 5_000, 200, 600_000)?,
                Some(20),
            )),
            // ADR-0221: decide waiting admissions promptly; drain while anything was claimed.
            Self::Admission => enabled("ADMISSION_SCHEDULER")?
                .then_some((period("ADMISSION_POLL_MS", 250, 50, 60_000)?, Some(1))),
            // ADR-0231: fire due one-shot routine occurrences; drain while a full batch was leased.
            Self::Routines => enabled("ROUTINES_SCHEDULER")?
                .then_some((period("ROUTINES_POLL_MS", 15_000, 200, 600_000)?, Some(20))),
            // ADR-0245: staged session media past its 24-hour deadline is disposed of.
            Self::MediaDisposal => Some((Duration::from_secs(60), Some(100))),
            // ADR-0203: the rules monitor; one pass visits every company with recent signals.
            Self::Monitor => {
                let on = enabled("MONITOR_SCHEDULER")?;
                on.then_some((period("MONITOR_POLL_MS", 60_000, 1_000, 3_600_000)?, None))
            }
        };
        Ok(schedule)
    }

    async fn pass(self, app: &App) -> Result<usize> {
        match self {
            Self::PushDelivery => {
                let report = resources::notifications::sender::run(app)
                    .await
                    .map_err(job_error)?;
                Ok(report["claimed"]
                    .as_u64()
                    .context("missing push claim count")? as usize)
            }
            Self::Reconciliation => resources::reconciliation::schedule::pass(app)
                .await
                .map_err(job_error),
            Self::TrackerSync => resources::trackers::schedule::pass(app)
                .await
                .map_err(job_error),
            Self::RunOutcomes => resources::outcomes::schedule::pass(app)
                .await
                .map_err(job_error),
            Self::DeploymentStatus => Ok(resources::releases::schedule::pass(app)
                .await
                .map_err(job_error)?
                .claimed),
            Self::PlanDrafts => Ok(aicos_api::plan_drafts::pass(&app.db).await?.claimed),
            Self::RunCancellation => {
                Ok(resources::cancellation::reconcile(&app.db, &app.execution)
                    .await?
                    .claimed)
            }
            Self::MandateHandoffs => resources::run_mandates::pass(app).await.map_err(job_error),
            Self::Monitor => resources::monitor::pass(app).await.map_err(job_error),
            Self::Admission => Ok(resources::admission::scheduler::pass(app).await?.claimed),
            Self::MediaDisposal => resources::sessions::media::dispose::pass(app)
                .await
                .map_err(job_error),
            Self::Routines => {
                let report = resources::routines::oneshot::pass(app)
                    .await
                    .map_err(job_error)?;
                if let Some(failed) = report["failed"].as_u64().filter(|n| *n > 0) {
                    eprintln!("Routines left {failed} occurrence(s) undecided");
                }
                Ok(report["claimed"]
                    .as_u64()
                    .context("missing routine claim count")? as usize)
            }
            Self::RunDispatch | Self::PlanDispatch => {
                let key = app
                    .work_key
                    .as_ref()
                    .context("WORKER_ENVELOPE_KEY is required")?;
                let dispatcher = resources::dispatch::Dispatcher {
                    db: &app.db,
                    execution: &app.execution,
                    signing_key: key.as_bytes(),
                };
                let pass = match self {
                    Self::PlanDispatch => dispatcher.reconcile_plans().await?,
                    _ => dispatcher.reconcile().await?,
                };
                Ok(pass.claimed)
            }
        }
    }
}

fn enabled(key: &str) -> Result<bool> {
    match std::env::var(key).as_deref() {
        Ok("true") | Err(std::env::VarError::NotPresent) => Ok(true),
        Ok("false") => Ok(false),
        _ => anyhow::bail!("{key} must be true or false"),
    }
}

fn period(key: &str, default: u64, min: u64, max: u64) -> Result<Duration> {
    let ms = match std::env::var(key) {
        Ok(raw) => raw
            .parse::<u64>()
            .with_context(|| format!("{key} must be an integer"))?,
        Err(std::env::VarError::NotPresent) => default,
        Err(e) => return Err(e.into()),
    };
    anyhow::ensure!(
        (min..=max).contains(&ms),
        "{key} must be between {min} and {max}"
    );
    Ok(Duration::from_millis(ms))
}

fn job_error(problem: crate::http::Problem) -> anyhow::Error {
    // Provider details may contain customer data; logs identify the failure class.
    anyhow::anyhow!("{}", problem.description().1)
}

pub(crate) async fn command(app: &App, args: &[String]) -> Result<()> {
    match args {
        [name] if name == "send-push-deliveries" => {
            let report = resources::notifications::sender::run(app)
                .await
                .map_err(job_error)?;
            println!("{report}");
        }
        [name] if name == "reconcile-deployment-status" => {
            let pass = resources::releases::schedule::pass(app)
                .await
                .map_err(job_error)?;
            println!("{}", serde_json::to_string(&pass)?);
        }
        // ADR-0202: the operator's fleet stop, with the owner credential (never the runtime role).
        [name, reason] if name == "fleet-stop" || name == "fleet-resume" => {
            let url = std::env::var("DATABASE_OWNER_URL")
                .context("DATABASE_OWNER_URL (the operator's migration credential) is required")?;
            let operator = std::env::var("AICOS_OPERATOR")
                .or_else(|_| std::env::var("USER"))
                .unwrap_or_else(|_| "operator".into());
            let pool = sqlx::PgPool::connect(&url).await?;
            let generation: i32 = sqlx::query_scalar(if name == "fleet-stop" {
                "SELECT ops.fleet_stop($1, $2)"
            } else {
                "SELECT ops.fleet_resume($1, $2)"
            })
            .bind(reason)
            .bind(&operator)
            .fetch_one(&pool)
            .await?;
            println!(
                "{}",
                serde_json::json!({ "generation": generation, "stopped": name == "fleet-stop" })
            );
        }
        [name] if name == "settle-mandate-handoffs" => {
            let (claimed, failed) = resources::run_mandates::report(app)
                .await
                .map_err(job_error)?;
            println!(
                "{}",
                serde_json::json!({ "claimed": claimed, "failed": failed })
            );
        }
        [name] if name == "schedule-admission" => {
            let pass = resources::admission::scheduler::pass(app).await?;
            println!("{}", serde_json::to_string(&pass)?);
        }
        [name] if name == "fire-routines" => {
            let report = resources::routines::oneshot::pass(app)
                .await
                .map_err(job_error)?;
            println!("{report}");
        }
        // ADR-0245: one disposal pass over expired staged session media (any instance).
        [name] if name == "dispose-session-media" => {
            let n = resources::sessions::media::dispose::pass(app)
                .await
                .map_err(job_error)?;
            println!("{}", serde_json::json!({ "disposed": n }));
        }
        [name] if name == "evaluate-monitor" => {
            let report = resources::monitor::report(app).await.map_err(job_error)?;
            println!("{report}");
        }
        [command, name] if command == "run-job" => {
            let report = match name.as_str() {
                "tracker-sync" => resources::trackers::schedule::run(app).await,
                "reconciliation" => resources::reconciliation::schedule::run(app).await,
                _ => anyhow::bail!("usage: aicos-api run-job tracker-sync|reconciliation"),
            }
            .map_err(job_error)?;
            println!("{report}");
        }
        _ => anyhow::bail!("unrecognized aicos-api command"),
    }
    Ok(())
}

pub(crate) struct Jobs {
    stop: watch::Sender<bool>,
    tasks: JoinSet<()>,
}

impl Jobs {
    pub(crate) fn start(app: &App) -> Result<Self> {
        let (stop, receiver) = watch::channel(false);
        let mut tasks = JoinSet::new();
        // ADR-0200: trace export runs whenever a collector is configured; it only reads and
        // settles the span outbox, so it is independent of the recovery jobs' switch.
        if let Some(cfg) = crate::trace_export::Config::from_env()? {
            tasks.spawn(crate::trace_export::run(
                app.db.clone(),
                cfg,
                receiver.clone(),
            ));
        }
        // ADR-0221/0231: the admission and routine schedulers can each run on their own
        // (ADMISSION_SCHEDULER=true, ROUTINES_SCHEDULER=true) while the other recovery jobs are off.
        let all = enabled("AICOS_BACKGROUND_JOBS")?;
        let solo = |key: &str| !all && std::env::var(key).as_deref() == Ok("true");
        let (admission_only, routines_only) =
            (solo("ADMISSION_SCHEDULER"), solo("ROUTINES_SCHEDULER"));
        if !all && !admission_only && !routines_only {
            return Ok(Self { stop, tasks });
        }
        let mut schedules = Vec::new();
        for job in [
            Job::PushDelivery,
            Job::Reconciliation,
            Job::TrackerSync,
            Job::RunOutcomes,
            Job::DeploymentStatus,
            Job::PlanDrafts,
            Job::RunDispatch,
            Job::PlanDispatch,
            Job::RunCancellation,
            Job::MandateHandoffs,
            Job::Monitor,
            Job::Admission,
            Job::Routines,
            Job::MediaDisposal,
        ] {
            let solo_job = (admission_only && matches!(job, Job::Admission))
                || (routines_only && matches!(job, Job::Routines));
            if !all && !solo_job {
                continue;
            }
            if let Some((period, drain_at)) = job.schedule()? {
                schedules.push((job, period, drain_at));
            }
        }
        for (job, period, drain_at) in schedules {
            let app = app.clone();
            let receiver = receiver.clone();
            tasks.spawn(async move {
                poll(period, drain_at, receiver, || async {
                    let result = job.pass(&app).await;
                    match &result {
                        Ok(claimed) if *claimed > 0 => eprintln!("{job:?} claimed {claimed}"),
                        Err(error) => eprintln!("{job:?} poll failed: {error}"),
                        _ => {}
                    }
                    result.unwrap_or_default()
                })
                .await;
            });
        }
        Ok(Self { stop, tasks })
    }

    pub(crate) async fn stop(mut self) {
        self.stop.send_replace(true);
        while let Some(result) = self.tasks.join_next().await {
            if let Err(error) = result {
                eprintln!("background job ended unexpectedly: {error}");
            }
        }
    }
}

async fn poll<F: Future<Output = usize>>(
    interval: Duration,
    drain_at: Option<usize>,
    mut stop: watch::Receiver<bool>,
    mut pass: impl FnMut() -> F,
) {
    while !*stop.borrow() {
        let claimed = pass().await;
        if !drain_at.is_some_and(|limit| claimed >= limit) {
            tokio::select! {
                _ = tokio::time::sleep(interval) => {}
                _ = stop.changed() => return,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use tokio::sync::Notify;

    #[tokio::test]
    async fn drains_full_batches_then_wakes_idle_poll_on_shutdown() {
        let (stop, receiver) = watch::channel(false);
        let passes = Arc::new(AtomicUsize::new(0));
        let done = Arc::new(Notify::new());
        let task = tokio::spawn({
            let (passes, done) = (passes.clone(), done.clone());
            async move {
                poll(Duration::from_secs(60), Some(20), receiver, || async {
                    if passes.fetch_add(1, Ordering::SeqCst) == 0 {
                        return 20;
                    }
                    done.notify_one();
                    0
                })
                .await;
            }
        });
        tokio::time::timeout(Duration::from_secs(2), done.notified())
            .await
            .unwrap();
        stop.send_replace(true);
        tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(passes.load(Ordering::SeqCst), 2);
    }
}
