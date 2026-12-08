//! ADR-0219 addendum (09b): this installation reports what it supports, pins files a person sent
//! for one of its roots (upload) and sends a pinned file back to the person who asked (download).
//! Bytes pass only through the platform's private relay under this installation's own lease;
//! the pin lives in this installation's state, never in a granted root.
use crate::client::{Platform, capped};
use aicos_worker_execution::{folder_intake, folder_roots::Root};
use anyhow::{Result, ensure};
use reqwest::StatusCode;
use serde::Deserialize;
use serde_json::json;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    direction: String,
    handle: String,
    generation: i32,
    item_id: String,
    size_bytes: u64,
    digest: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Lease {
    transfer_id: uuid::Uuid,
    lease_id: uuid::Uuid,
    input: Input,
}

/// What this installation supports: intake and duplicate scans always (with an identity), and
/// import/copy batches only when it serves write-back. `dedup-guard-v1` (10b) also says that
/// this worker's batch publication enforces a survivor guard. `git-index-v1` (10c): this host
/// runs Git, inspects worktrees and changes an index only on roots it serves writable.
pub async fn report_capabilities(api: &Platform, write_back: bool) -> Result<()> {
    let Some(installation) = api.installation.as_ref().map(|i| i.id) else {
        return Ok(());
    };
    let mut capabilities = vec!["intake-v1", "dedup-guard-v1"];
    if write_back {
        capabilities.push("batch-ops-v2");
    }
    if crate::git_index::available() {
        capabilities.push("git-index-v1");
    }
    let res = api
        .http
        .put(api.config.api.join(&format!(
            "/v1/worker-pools/installations/{installation}/folder-capabilities"
        ))?)
        .bearer_auth(api.bearer().await?)
        .json(&json!({ "capabilities": capabilities }))
        .timeout(Duration::from_secs(15))
        .send()
        .await?;
    ensure!(
        res.status().is_success(),
        "capability report failed with HTTP {}",
        res.status()
    );
    Ok(())
}

async fn read_capped(mut res: reqwest::Response, max: u64) -> Result<Vec<u8>> {
    ensure!(
        res.content_length().is_none_or(|n| n <= max),
        "the file exceeds {max} bytes"
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await? {
        ensure!(
            bytes.len() as u64 + chunk.len() as u64 <= max,
            "the file exceeds {max} bytes"
        );
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// Move one transfer's bytes; `Err((outcome, reason))` is a refusal to report.
async fn transfer(
    api: &Platform,
    route: &str,
    lease: &str,
    roots: &[Root],
    input: &Input,
) -> Result<(), (&'static str, String)> {
    let state = &api.config.state;
    let served = roots
        .iter()
        .any(|r| r.handle == input.handle && r.generation == input.generation);
    if !served {
        return Err((
            "changed",
            "This installation no longer serves that folder as it was granted.".into(),
        ));
    }
    let url = api
        .config
        .api
        .join(&format!("{route}/content?leaseId={lease}"))
        .map_err(|e| ("unavailable", e.to_string()))?;
    let bearer = api
        .bearer()
        .await
        .map_err(|e| ("unavailable", e.to_string()))?;
    let unavailable = |e: anyhow::Error| ("unavailable", e.to_string());
    if input.direction == "upload" {
        let res = api
            .http
            .get(url)
            .bearer_auth(bearer)
            .timeout(Duration::from_secs(60))
            .send()
            .await
            .map_err(|e| unavailable(e.into()))?;
        if res.status() == StatusCode::GONE {
            return Err((
                "missing",
                "The sent bytes are no longer held by the platform.".into(),
            ));
        }
        if !res.status().is_success() {
            return Err((
                "unavailable",
                format!("fetching the file failed with HTTP {}", res.status()),
            ));
        }
        let bytes = read_capped(res, folder_intake::ITEM_BYTES)
            .await
            .map_err(unavailable)?;
        folder_intake::pin(
            state,
            &input.handle,
            &input.item_id,
            input.size_bytes,
            &input.digest,
            &bytes,
        )
        .map_err(|r| ("refused", r.to_owned()))
    } else {
        let Some(bytes) = folder_intake::read(state, &input.handle, &input.item_id, &input.digest)
        else {
            return Err((
                "missing",
                "The pinned file is no longer on this installation.".into(),
            ));
        };
        let res = api
            .http
            .put(url)
            .bearer_auth(bearer)
            .header("content-type", "application/octet-stream")
            .body(bytes)
            .timeout(Duration::from_secs(60))
            .send()
            .await
            .map_err(|e| unavailable(e.into()))?;
        if !res.status().is_success() {
            return Err((
                "unavailable",
                format!("sending the file failed with HTTP {}", res.status()),
            ));
        }
        Ok(())
    }
}

// ponytail: no renewal; one file is at most 16 MiB and moves well inside the 60-second lease.
// Renew from a timer (as file batches do) if transfers ever carry larger files.
async fn answer(api: &Platform, base: &str, roots: &[Root], lease: Lease) -> Result<()> {
    let route = format!("{base}/{}", lease.transfer_id);
    let lease_id = lease.lease_id.to_string();
    let (path, body) = match transfer(api, &route, &lease_id, roots, &lease.input).await {
        Ok(()) => (
            "result",
            json!({"leaseId": lease_id,
                   "result": {"sizeBytes": lease.input.size_bytes, "digest": lease.input.digest}}),
        ),
        Err((outcome, reason)) => (
            "fail",
            json!({"leaseId": lease_id, "outcome": outcome,
                   "reason": reason.chars().take(300).collect::<String>()}),
        ),
    };
    let status = api
        .post(&format!("{route}/{path}"), &body, 30)
        .await?
        .status();
    ensure!(
        matches!(status.as_u16(), 200 | 204 | 404 | 409 | 410),
        "folder intake {path} failed with HTTP {status}"
    );
    Ok(())
}

/// Lease and answer intake transfers until stopped.
pub async fn serve(api: Platform, roots: Vec<Root>, stop: CancellationToken) {
    let Some(installation) = api.installation.as_ref().map(|i| i.id) else {
        log::warn!("file intake needs PRIVATE_POOL_IDENTITY=installation; none is served");
        return;
    };
    let base = format!("/v1/worker-pools/installations/{installation}/folder-intake-jobs");
    while !stop.is_cancelled() {
        let leased = async {
            let res = api
                .post(&format!("{base}/lease"), &json!({"waitSeconds": 20}), 35)
                .await?;
            if res.status() == StatusCode::NO_CONTENT {
                return Ok(None);
            }
            ensure!(
                res.status().is_success(),
                "intake lease failed with HTTP {}",
                res.status()
            );
            Ok(Some(serde_json::from_slice::<Lease>(&capped(res).await?)?))
        };
        let next: Result<Option<Lease>> =
            tokio::select! {_ = stop.cancelled() => return, r = leased => r};
        let outcome = match next {
            Ok(Some(lease)) => {
                log::info!("folder intake transfer leased: {}", lease.transfer_id);
                answer(&api, &base, &roots, lease).await
            }
            Ok(None) => continue,
            Err(e) => Err(e),
        };
        if let Err(e) = outcome {
            log::warn!("folder intake: {e}");
            tokio::select! {_ = stop.cancelled() => return, _ = tokio::time::sleep(Duration::from_secs(5)) => {}}
        }
    }
}
