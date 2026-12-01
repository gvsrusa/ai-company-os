use crate::{
    client::{Job, Platform, capped, deadline_header},
    reports::Reports,
};
use aicos_worker_execution::{Executor, JobError, Mutations};
use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::{
    task::{JoinHandle, JoinSet},
    time::{Instant, sleep, sleep_until},
};
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub struct Worker {
    pub api: Platform,
    pub executor: Arc<Executor>,
    pub reports: Reports,
    pub leasing: CancellationToken,
    pub stop: CancellationToken,
    /// 20 seconds in production; shortened only by tests.
    pub renew_every: Duration,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Renewed {
    lease_expires_at: String,
}
enum Renewal {
    Refused,
    Confirmed(String, Instant),
    Unchanged,
}

impl Worker {
    async fn renew(&self, id: uuid::Uuid, lease: uuid::Uuid) -> Result<Renewal> {
        let sent = Instant::now();
        let res = self
            .api
            .post(
                &format!("/v1/worker-pools/jobs/{id}/renew"),
                &json!({"leaseId":lease.to_string()}),
                15,
            )
            .await?;
        if matches!(res.status().as_u16(), 404 | 409) {
            return Ok(Renewal::Refused);
        }
        ensure!(
            res.status().is_success(),
            "renewal failed with HTTP {}",
            res.status()
        );
        let date = res
            .headers()
            .get(reqwest::header::DATE)
            .and_then(|s| s.to_str().ok())
            .map(str::to_owned);
        let body: Renewed = serde_json::from_slice(&capped(res).await?)?;
        if !aicos_stop_reports::valid_report_timestamp(&body.lease_expires_at) {
            return Ok(Renewal::Unchanged);
        }
        Ok(
            deadline_header(sent, &body.lease_expires_at, date.as_deref())
                .map_or(Renewal::Unchanged, |t| {
                    Renewal::Confirmed(body.lease_expires_at, t)
                }),
        )
    }
    async fn work(&self, mut job: Job, sent: Instant, date: Option<String>) -> Result<()> {
        let execution = self.executor.clone();
        let input = std::mem::take(&mut job.input);
        let kind = job.kind.clone();
        self.supervise(job, sent, date, move |signal, issued| {
            tokio::spawn(async move {
                execution
                    .execute(&kind, Value::Object(input), &signal, &issued)
                    .await
            })
        })
        .await
    }
    /// Runs one leased job until it finishes or the claim ends. Execution starts only while the
    /// lease is valid and is cancelled when the claim ends.
    async fn supervise<F>(
        &self,
        job: Job,
        sent: Instant,
        date: Option<String>,
        start: F,
    ) -> Result<()>
    where
        F: FnOnce(CancellationToken, Mutations) -> JoinHandle<Result<Value, JobError>>,
    {
        let mut expiry = job.lease_expires_at.clone();
        let mut deadline = deadline_header(sent, &expiry, date.as_deref()).unwrap_or(sent);
        let mutations = Mutations::default();
        if deadline <= Instant::now() {
            self.reports
                .record(&job, "lease_expired", &expiry, &mutations);
            return Ok(());
        }
        let cancel = CancellationToken::new();
        let mut task = start(cancel.clone(), mutations.clone());
        let mut renewals = JoinSet::new();
        let every = self.renew_every;
        let mut timer = tokio::time::interval_at(Instant::now() + every, every);
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let stopped = loop {
            tokio::select! {biased;
                _=self.stop.cancelled()=>break None,
                _=self.api.revoked.cancelled()=>break None,
                _=sleep_until(deadline)=>break Some("lease_expired"),
                Some(Ok(Ok(answer)))=renewals.join_next(),if !renewals.is_empty()=>match answer{
                    Renewal::Refused=>break Some("renewal_refused"),
                    Renewal::Confirmed(next,t) if Instant::now()<deadline && t>deadline=>{deadline=t;expiry=next;}
                    _=>{}
                },
                done=&mut task=>{
                    if Instant::now()>=deadline{break Some("lease_expired");}
                    let result=done?;
                    let (path,body)=match result {
                        Ok(value)=>("result",json!({"result":value})),
                        Err(e)=>("fail",json!({"errorType":e.kind,"message":e.message.chars().take(1000).collect::<String>(),"retryable":e.retryable}))
                    };
                    tokio::select!{biased;_=self.stop.cancelled()=>{},_=self.api.revoked.cancelled()=>{},
                        _=sleep_until(deadline)=>break Some("lease_expired"),
                        result=self.api.answer(&job,path,body)=>result?};
                    break None;
                }
                _=timer.tick()=>{let worker=self.clone();let (id,lease)=(job.job_id,job.lease_id);renewals.spawn(async move{worker.renew(id,lease).await});}
            }
        };
        cancel.cancel();
        if let Some(reason) = stopped {
            self.reports.record(&job, reason, &expiry, &mutations);
        }
        Ok(())
    }
    pub async fn run(self) {
        let mut backoff = Duration::from_secs(1);
        loop {
            let attempt = tokio::select! {biased;_=self.leasing.cancelled()=>return,_=self.api.revoked.cancelled()=>return,v=self.api.lease()=>v};
            let result = match attempt {
                Ok(Some((job, sent, date))) => {
                    backoff = Duration::from_secs(1);
                    log::info!("job leased: {} {}", job.job_id, job.kind);
                    self.work(job, sent, date).await
                }
                Ok(None) => {
                    backoff = Duration::from_secs(1);
                    continue;
                }
                Err(e) => Err(e),
            };
            if result.is_err() {
                tokio::select! {_=self.leasing.cancelled()=>return,_=self.api.revoked.cancelled()=>return,_=sleep(backoff)=>{}};
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        }
    }
}

#[cfg(test)]
#[path = "worker_tests.rs"]
mod tests;
