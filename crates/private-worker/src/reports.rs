use crate::{
    client::{Job, Platform},
    config::VERSION,
};
use aicos_stop_reports::{Body, Operation, Store};
use aicos_worker_execution::Mutations;
use chrono::Utc;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub struct Reports {
    pub store: Arc<Store>,
    pub platform: Platform,
    pub stop: CancellationToken,
}
impl Reports {
    pub async fn resume(&self) {
        match self
            .store
            .execute(Operation::Pending, Utc::now().timestamp_millis())
        {
            Ok(reports) => {
                for item in reports.entries {
                    let until =
                        aicos_stop_reports::report_timestamp_millis(&item.expires_at).unwrap_or(0);
                    let remaining =
                        until.saturating_sub(Utc::now().timestamp_millis()).max(0) as u64;
                    let body = serde_json::to_value(&item.body).expect("serializable stop report");
                    self.spawn(
                        item.job_id,
                        item.attempt,
                        body,
                        Duration::from_millis(remaining),
                        true,
                    );
                }
            }
            Err(_) => log::warn!("stop reports could not be read; none resumed"),
        }
    }
    pub fn record(&self, job: &Job, reason: &str, last_expiry: &str, mutations: &Mutations) {
        let id = job.job_id.to_string();
        let body = json!({"leaseId":job.lease_id.to_string(),"reason":reason,"mutations":mutations.snapshot(),"version":VERSION,
            "confirmedLeaseExpiresAt":aicos_stop_reports::valid_report_timestamp(last_expiry).then_some(last_expiry)});
        let parsed: Body = match serde_json::from_value(body.clone()) {
            Ok(v) => v,
            Err(_) => {
                log::warn!("invalid stop report");
                return;
            }
        };
        let saved = self
            .store
            .execute(
                Operation::Save {
                    job_id: id.clone(),
                    attempt: job.attempt,
                    body: parsed,
                    ttl_ms: 3_600_000,
                    max_entries: 256,
                },
                Utc::now().timestamp_millis(),
            )
            .is_ok_and(|v| !v.entries.is_empty());
        if !saved {
            log::warn!("stop report could not be persisted; it is kept in memory only");
        }
        self.spawn(id, job.attempt, body, Duration::from_secs(3600), saved)
    }
    fn spawn(&self, id: String, attempt: u8, body: Value, ttl: Duration, saved: bool) {
        let this = self.clone();
        tokio::spawn(async move {
            let until = Instant::now() + ttl;
            let mut delay = Duration::from_secs(5);
            let path = format!("/v1/worker-pools/jobs/{id}/stopped");
            loop {
                let sent = tokio::select! {biased; _=this.stop.cancelled()=>return,_=this.platform.revoked.cancelled()=>return,
                r=this.platform.post(&path,&body,15)=>r.map(|r|r.status().as_u16())};
                if this.platform.revoked.is_cancelled() || this.stop.is_cancelled() {
                    return;
                }
                if sent.is_ok_and(|status| status < 500 && status != 429)
                    || Instant::now() + delay > until
                {
                    break;
                }
                tokio::select! {_=this.stop.cancelled()=>return,_=this.platform.revoked.cancelled()=>return,_=tokio::time::sleep(delay)=>{}};
                delay = (delay * 2).min(Duration::from_secs(60));
            }
            if saved
                && this
                    .store
                    .execute(
                        Operation::Remove {
                            job_id: id,
                            attempt,
                        },
                        Utc::now().timestamp_millis(),
                    )
                    .is_err()
            {
                log::warn!("stop report entry not removed");
            }
        });
    }
}
