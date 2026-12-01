use crate::{
    config::{Config, VERSION},
    installation::{Installation, Rejected},
};
use anyhow::{Context, Result, ensure};
use chrono::DateTime;
use reqwest::{Client, Response, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub struct Platform {
    pub config: Arc<Config>,
    pub http: Client,
    pub revoked: CancellationToken,
    /// ADR-0195: this installation's identity; `None` keeps using the shared pool token.
    pub installation: Option<Arc<Installation>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Identity {
    pub pool_id: uuid::Uuid,
    pub tenant_id: uuid::Uuid,
    task_queue: String,
    offline_after_seconds: i64,
    /// ADR-0204: the runtime components the operator retired; sent only to a worker that
    /// reported its own components with the heartbeat.
    #[serde(default)]
    pub retired_runtimes: Vec<aicos_sandbox::runtime::Retirement>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Job {
    pub job_id: uuid::Uuid,
    pub lease_id: uuid::Uuid,
    pub kind: String,
    pub input: serde_json::Map<String, Value>,
    pub attempt: u8,
    pub lease_expires_at: String,
}

pub async fn capped(mut res: Response) -> Result<Vec<u8>> {
    const MAX: usize = 2 * 1024 * 1024;
    ensure!(
        res.content_length().is_none_or(|n| n <= MAX as u64),
        "control plane answer exceeds {MAX} bytes"
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await? {
        ensure!(
            bytes.len() + chunk.len() <= MAX,
            "control plane answer exceeds {MAX} bytes"
        );
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub fn deadline_header(sent: Instant, expiry: &str, server_date: Option<&str>) -> Option<Instant> {
    let exp = DateTime::parse_from_rfc3339(expiry)
        .ok()?
        .timestamp_millis();
    let server = server_date
        .and_then(|s| httpdate::parse_http_date(s).ok())
        .and_then(|d| d.duration_since(std::time::UNIX_EPOCH).ok());
    let span = server.map_or(60_000, |d| {
        exp.saturating_sub(d.as_millis() as i64).clamp(0, 60_000)
    });
    sent.checked_add(Duration::from_millis((span - 2000).max(0) as u64))
}
impl Platform {
    pub(crate) async fn bearer(&self) -> Result<String> {
        let Some(installation) = &self.installation else {
            return Ok(self.config.token.clone());
        };
        match installation.bearer(&self.http, &self.config.api).await {
            Err(e) if e.is::<Rejected>() => {
                self.revoked.cancel();
                Err(e)
            }
            other => other,
        }
    }
    pub async fn post(&self, path: &str, body: &Value, seconds: u64) -> Result<Response> {
        // An installation credential refused once is replaced and the call tried again: only a
        // refused fresh credential (or a refused pool token) means this worker lost access.
        for retry in [true, false] {
            let res = self
                .http
                .post(self.config.api.join(path)?)
                .bearer_auth(self.bearer().await?)
                .json(body)
                .timeout(Duration::from_secs(seconds))
                .send()
                .await
                .context("control plane request failed")?;
            if res.status() != StatusCode::UNAUTHORIZED {
                return Ok(res);
            }
            match &self.installation {
                Some(installation) if retry => installation.forget().await,
                _ => break,
            }
        }
        self.revoked.cancel();
        anyhow::bail!("the worker's credential was rejected (revoked?)");
    }
    pub async fn heartbeat(&self) -> Result<Identity> {
        // ADR-0204: report what this host would execute sandboxed jobs on. A platform that
        // predates runtime inventory refuses the field; fall back to the plain heartbeat.
        let components =
            aicos_worker_execution::worktree::host_components(&self.config.runners).await;
        let mut res = self
            .post(
                "/v1/worker-pools/heartbeat",
                &json!({"version":VERSION,"runtime":{"components":components}}),
                10,
            )
            .await?;
        if res.status() == StatusCode::BAD_REQUEST {
            res = self
                .post(
                    "/v1/worker-pools/heartbeat",
                    &json!({"version":VERSION}),
                    10,
                )
                .await?;
        }
        ensure!(
            res.status().is_success(),
            "heartbeat failed with HTTP {}",
            res.status()
        );
        let identity: Identity = serde_json::from_slice(&capped(res).await?)?;
        ensure!(
            identity.task_queue.strip_prefix("pool-").is_some_and(
                |s| s.len() == 36 && s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
            ),
            "invalid heartbeat answer"
        );
        let _ = identity.offline_after_seconds;
        Ok(identity)
    }
    pub async fn lease(&self) -> Result<Option<(Job, Instant, Option<String>)>> {
        let sent = Instant::now();
        let res = self
            .post(
                "/v1/worker-pools/jobs/lease",
                &json!({"version":VERSION,"waitSeconds":20}),
                35,
            )
            .await?;
        if res.status() == StatusCode::NO_CONTENT {
            return Ok(None);
        }
        ensure!(
            res.status().is_success(),
            "lease failed with HTTP {}",
            res.status()
        );
        let date = res
            .headers()
            .get(reqwest::header::DATE)
            .and_then(|d| d.to_str().ok())
            .map(str::to_owned);
        let job: Job = serde_json::from_slice(&capped(res).await?)?;
        ensure!(
            job.attempt > 0
                && matches!(
                    job.kind.as_str(),
                    "model_step"
                        | "prepare_workspace"
                        | "workspace_tool"
                        | "run_tests"
                        | "publish"
                        | "baseline_tests"
                        | "plan_step"
                ),
            "invalid job lease"
        );
        Ok(Some((job, sent, date)))
    }
    pub async fn answer(&self, job: &Job, path: &str, mut body: Value) -> Result<()> {
        body["leaseId"] = job.lease_id.to_string().into();
        let route = |suffix: &str| format!("/v1/worker-pools/jobs/{}/{suffix}", job.job_id);
        let mut status = self.post(&route(path), &body, 30).await?.status();
        if status == StatusCode::PAYLOAD_TOO_LARGE && path == "result" {
            status=self.post(&route("fail"),&json!({"leaseId":job.lease_id.to_string(),"errorType":"PoolJobFailed","message":"the result exceeds 1 MB","retryable":false}),30).await?.status();
        }
        ensure!(
            matches!(status.as_u16(), 204 | 404 | 409 | 413),
            "job {path} failed with HTTP {status}"
        );
        Ok(())
    }
}
