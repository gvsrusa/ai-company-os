//! Cowork 10b: hash the files of granted roots on this installation to find identical copies.
//! Leased from its own queue (`dedup-guard-v1`), so older workers never see a scan; a scan
//! changes nothing, and only relative paths, sizes, digests and opaque file identities leave the
//! machine. Removals go through guarded file batches (`folder_batches`).
use crate::client::{Platform, capped};
use aicos_worker_execution::{file_duplicates, folder_roots::Root};
use anyhow::{Result, ensure};
use reqwest::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio_util::sync::CancellationToken;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Lease {
    scan_id: uuid::Uuid,
    lease_id: uuid::Uuid,
    input: Value,
}

async fn answer(api: &Platform, base: &str, roots: Arc<Vec<Root>>, lease: Lease) -> Result<()> {
    let route = |s: &str| format!("{base}/{}/{s}", lease.scan_id);
    let id = json!({"leaseId": lease.lease_id});
    let input = lease.input.clone();
    let mut work = tokio::task::spawn_blocking(move || {
        file_duplicates::scan(
            &roots,
            &input,
            Duration::from_secs(file_duplicates::SECONDS),
        )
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
        "duplicate scan {path} failed with HTTP {status}"
    );
    Ok(())
}

/// Lease and answer duplicate scans until stopped.
pub async fn serve(api: Platform, roots: Vec<Root>, stop: CancellationToken) {
    let Some(installation) = api.installation.as_ref().map(|i| i.id) else {
        return;
    };
    let roots = Arc::new(roots);
    let base = format!("/v1/worker-pools/installations/{installation}/file-duplicate-jobs");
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
                "duplicate scan lease failed with HTTP {}",
                res.status()
            );
            Ok(Some(serde_json::from_slice::<Lease>(&capped(res).await?)?))
        };
        let next = tokio::select! {_ = stop.cancelled() => return, r = leased => r};
        let outcome = match next {
            Ok(Some(lease)) => {
                log::info!("duplicate scan leased: {}", lease.scan_id);
                answer(&api, &base, roots.clone(), lease).await
            }
            Ok(None) => continue,
            Err(e) => Err(e),
        };
        if let Err(e) = outcome {
            log::warn!("duplicate scans: {e}");
            tokio::select! {_ = stop.cancelled() => return, _ = tokio::time::sleep(Duration::from_secs(5)) => {}}
        }
    }
}
