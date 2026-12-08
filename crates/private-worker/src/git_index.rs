//! Cowork 10c (ADR-0235): inspect granted Git worktrees and change one worktree's index exactly
//! as reviewed. Leased from its own queue (`git-index-v1`), so older workers never see a Git
//! instruction; only relative paths, states, digests, bounded diffs and receipts leave the
//! machine. Mutations run only on roots this host serves writable.
use crate::client::{Platform, capped};
use aicos_worker_execution::{folder_roots::Root, git_index};
use anyhow::{Result, ensure};
use reqwest::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{path::PathBuf, sync::Arc, time::Duration};
use tokio_util::sync::CancellationToken;

/// Whether this host can run Git at all (reported as `git-index-v1`).
pub fn available() -> bool {
    std::process::Command::new("git")
        .arg("--version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Lease {
    attempt_id: uuid::Uuid,
    lease_id: uuid::Uuid,
    kind: String,
    input: Value,
}

async fn answer(
    api: &Platform,
    base: &str,
    roots: Arc<Vec<Root>>,
    state: PathBuf,
    installation: String,
    lease: Lease,
) -> Result<()> {
    let route = |s: &str| format!("{base}/{}/{s}", lease.attempt_id);
    let id = json!({"leaseId": lease.lease_id});
    let (kind, input) = (lease.kind.clone(), lease.input.clone());
    let mut work = tokio::task::spawn_blocking(move || {
        if kind == "inspect" {
            git_index::inspect(&roots, &input)
        } else {
            git_index::mutate(&roots, &state, &installation, &input)
        }
    });
    let outcome = loop {
        tokio::select! {
            done = &mut work => break done?,
            _ = tokio::time::sleep(Duration::from_secs(20)) => {
                let _ = api.post(&route("renew"), &id, 10).await;
            }
        }
    };
    let (path, body) = match outcome {
        Ok(result) => (
            "result",
            json!({"leaseId": lease.lease_id, "result": result}),
        ),
        Err(reason) => (
            "fail",
            json!({"leaseId": lease.lease_id, "reason": reason.chars().take(300).collect::<String>()}),
        ),
    };
    let status = api.post(&route(path), &body, 30).await?.status();
    ensure!(
        matches!(status.as_u16(), 200 | 204 | 404 | 409),
        "Git index {path} failed with HTTP {status}"
    );
    Ok(())
}

/// Lease and answer Git index attempts until stopped.
pub async fn serve(api: Platform, roots: Vec<Root>, stop: CancellationToken) {
    let Some(installation) = api.installation.as_ref().map(|i| i.id) else {
        return;
    };
    let roots = Arc::new(roots);
    let state = api.config.state.clone();
    let base = format!("/v1/worker-pools/installations/{installation}/git-index-jobs");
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
                "Git index lease failed with HTTP {}",
                res.status()
            );
            Ok(Some(serde_json::from_slice::<Lease>(&capped(res).await?)?))
        };
        let next = tokio::select! {_ = stop.cancelled() => return, r = leased => r};
        let outcome = match next {
            Ok(Some(lease)) => {
                log::info!(
                    "Git index attempt leased: {} ({})",
                    lease.attempt_id,
                    lease.kind
                );
                answer(
                    &api,
                    &base,
                    roots.clone(),
                    state.clone(),
                    installation.to_string(),
                    lease,
                )
                .await
            }
            Ok(None) => continue,
            Err(e) => Err(e),
        };
        if let Err(e) = outcome {
            log::warn!("Git index attempts: {e}");
            tokio::select! {_ = stop.cancelled() => return, _ = tokio::time::sleep(Duration::from_secs(5)) => {}}
        }
    }
}
