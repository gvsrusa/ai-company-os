//! ADR-0226: stage, publish and reconcile reviewed file batches on this installation's writable
//! roots. Served only when the operator declares this host dedicated
//! (`PRIVATE_POOL_FOLDER_WRITE=dedicated`) and only for roots marked `"write": true` in the
//! PRIVATE_POOL_FOLDER_ROOTS file; the platform separately requires an owner's opt-in of this
//! installation. Leased from its own queue, so read-only and older workers never see a
//! publication. Host paths and file bytes stay on this machine.
use crate::client::{Platform, capped};
use aicos_worker_execution::{
    folder_batches::{self, Finish, Receipt},
    folder_roots::Root,
};
use anyhow::{Result, ensure};
use reqwest::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio_util::sync::CancellationToken;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Lease {
    attempt_id: uuid::Uuid,
    lease_id: uuid::Uuid,
    input: Value,
}

/// Whether this host serves write-back: `PRIVATE_POOL_FOLDER_WRITE=dedicated` (anything else,
/// or unset, keeps every root read-only).
pub fn enabled() -> Result<bool> {
    match std::env::var("PRIVATE_POOL_FOLDER_WRITE").as_deref() {
        Ok("dedicated") => Ok(true),
        Ok("") | Err(_) => Ok(false),
        Ok(other) => {
            anyhow::bail!("PRIVATE_POOL_FOLDER_WRITE must be `dedicated` or unset, not {other:?}")
        }
    }
}

/// Report one receipt: `Some(proceed)` once the platform recorded it (`false`: the grant, root or
/// installation changed, stop before the next change); `None` when it was not delivered.
async fn send_receipt(api: &Platform, route: &str, lease: &str, receipt: &Receipt) -> Option<bool> {
    let res = api
        .post(route, &json!({"leaseId": lease, "receipt": receipt}), 15)
        .await
        .ok()?;
    if !res.status().is_success() {
        return None;
    }
    let body: Value = serde_json::from_slice(&capped(res).await.ok()?).ok()?;
    body["proceed"].as_bool()
}

async fn answer(api: &Platform, base: &str, roots: Arc<Vec<Root>>, lease: Lease) -> Result<()> {
    let state = api.config.state.clone();
    let input = lease.input.clone();
    let route = |s: &str| format!("{base}/{}/{s}", lease.attempt_id);
    let lease_id = lease.lease_id.to_string();
    let runtime = tokio::runtime::Handle::current();
    let reporter = (api.clone(), route("receipts"), lease_id.clone());
    let undelivered = Arc::new(AtomicBool::new(false));
    let lost = undelivered.clone();
    let mut work = tokio::task::spawn_blocking(move || {
        let (api, path, lease) = reporter;
        folder_batches::answer(&roots, &state, &input, &mut |r| {
            // Durable in the journal first; then acknowledged one by one.
            match runtime.block_on(send_receipt(&api, &path, &lease, r)) {
                Some(proceed) => proceed,
                None => {
                    lost.store(true, Ordering::SeqCst);
                    false
                }
            }
        })
    });
    let id = json!({"leaseId": lease_id});
    let finish = loop {
        tokio::select! {
            done = &mut work => break done?,
            _ = tokio::time::sleep(Duration::from_secs(20)) => {
                // A lost lease ends the attempt; the journal keeps what was done, and the next
                // lease or a reconciliation reports it.
                let _ = api.post(&route("renew"), &id, 10).await;
            }
        }
    };
    if undelivered.load(Ordering::SeqCst) {
        // Never complete over an unacknowledged change: the attempt's lease runs out and the
        // platform asks for reconciliation, which reads the journal.
        anyhow::bail!(
            "a file batch receipt was not delivered; leaving the attempt to reconciliation"
        );
    }
    let (path, body) = match finish {
        Finish::Result(result) => ("result", json!({"leaseId": lease_id, "result": result})),
        Finish::Fail(reason) => (
            "fail",
            json!({"leaseId": lease_id, "reason": reason.chars().take(300).collect::<String>()}),
        ),
    };
    let status = api.post(&route(path), &body, 30).await?.status();
    ensure!(
        matches!(status.as_u16(), 200 | 204 | 404 | 409),
        "file batch {path} failed with HTTP {status}"
    );
    Ok(())
}

/// Lease and answer file-batch attempts until stopped.
pub async fn serve(api: Platform, roots: Vec<Root>, stop: CancellationToken) {
    let Some(installation) = api.installation.as_ref().map(|i| i.id) else {
        log::warn!("file batches need PRIVATE_POOL_IDENTITY=installation; none are served");
        return;
    };
    // Every root is passed: a cross-root copy reads its source from a read-only root of this
    // installation; only roots marked writable are ever changed (`root_for`).
    if !roots.iter().any(|r| r.write) {
        log::warn!("PRIVATE_POOL_FOLDER_WRITE=dedicated but no root is marked \"write\": true");
        return;
    }
    log::info!(
        "file batches served for {} writable folder root(s)",
        roots.iter().filter(|r| r.write).count()
    );
    let roots = Arc::new(roots);
    let base = format!("/v1/worker-pools/installations/{installation}/file-batch-jobs");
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
                "file batch lease failed with HTTP {}",
                res.status()
            );
            Ok(Some(serde_json::from_slice::<Lease>(&capped(res).await?)?))
        };
        let next = tokio::select! {_ = stop.cancelled() => return, r = leased => r};
        let outcome = match next {
            Ok(Some(lease)) => {
                log::info!("file batch attempt leased: {}", lease.attempt_id);
                answer(&api, &base, roots.clone(), lease).await
            }
            Ok(None) => continue,
            Err(e) => Err(e),
        };
        if let Err(e) = outcome {
            log::warn!("file batches: {e}");
            tokio::select! {_ = stop.cancelled() => return, _ = tokio::time::sleep(Duration::from_secs(5)) => {}}
        }
    }
}
