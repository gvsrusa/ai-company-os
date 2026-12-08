//! ADR-0219: register this installation's private folder roots and answer the bounded reads the
//! platform leases to it. Roots come from the JSON file named by PRIVATE_POOL_FOLDER_ROOTS; host
//! paths stay in that file and are never sent or logged.
use crate::client::{Platform, capped};
use aicos_worker_execution::folder_roots::{self, Answer, Root};
use anyhow::{Result, ensure};
use reqwest::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio_util::sync::CancellationToken;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Lease {
    read_id: uuid::Uuid,
    lease_id: uuid::Uuid,
    input: Value,
}

pub fn configured() -> Result<Option<Vec<Root>>> {
    match std::env::var_os("PRIVATE_POOL_FOLDER_ROOTS") {
        Some(path) if !path.is_empty() => Ok(Some(folder_roots::load(path.as_ref())?)),
        _ => Ok(None),
    }
}

async fn register(api: &Platform, installation: uuid::Uuid, root: &Root) -> Result<()> {
    let url = api.config.api.join(&format!(
        "/v1/worker-pools/installations/{installation}/folder-roots/{}",
        root.handle
    ))?;
    let res = api
        .http
        .put(url)
        .bearer_auth(api.bearer().await?)
        .json(&json!({"generation": root.generation, "label": root.label}))
        .timeout(Duration::from_secs(10))
        .send()
        .await?;
    let status = res.status();
    let body: Value = serde_json::from_slice(&capped(res).await?).unwrap_or(Value::Null);
    ensure!(
        status.is_success(),
        "folder root {} was not registered: HTTP {status} {}",
        root.handle,
        body["code"].as_str().unwrap_or("")
    );
    log::info!(
        "folder root {} registered ({})",
        root.handle,
        body["outcome"].as_str().unwrap_or("")
    );
    Ok(())
}

async fn answer(api: &Platform, base: &str, roots: Arc<Vec<Root>>, lease: Lease) -> Result<()> {
    let state = api.config.state.clone();
    let input = lease.input.clone();
    let mut work =
        tokio::task::spawn_blocking(move || folder_roots::answer(&roots, &state, &input));
    let route = |s: &str| format!("{base}/{}/{s}", lease.read_id);
    let id = json!({"leaseId": lease.lease_id.to_string()});
    let answer = loop {
        tokio::select! {
            done = &mut work => break done?,
            _ = tokio::time::sleep(Duration::from_secs(20)) => {
                let res = api.post(&route("renew"), &id, 10).await?;
                if !res.status().is_success() {
                    // The read expired, was revoked or leased again: drop the answer.
                    work.abort();
                    return Ok(());
                }
            }
        }
    };
    let (path, body) = match answer {
        Answer::Result(result) => (
            "result",
            json!({"leaseId": id["leaseId"], "result": result}),
        ),
        Answer::Fail(outcome, reason) => (
            "fail",
            json!({"leaseId": id["leaseId"], "outcome": outcome, "reason": reason}),
        ),
    };
    let status = api.post(&route(path), &body, 30).await?.status();
    ensure!(
        matches!(status.as_u16(), 200 | 204 | 404 | 409),
        "folder read {path} failed with HTTP {status}"
    );
    Ok(())
}

/// Register the roots, then lease and answer reads until stopped. Only an installation's own
/// credential registers folders; a worker on the shared pool token serves none.
pub async fn serve(api: Platform, roots: Vec<Root>, stop: CancellationToken) {
    let Some(installation) = api.installation.as_ref().map(|i| i.id) else {
        log::warn!("folder roots need PRIVATE_POOL_IDENTITY=installation; none are served");
        return;
    };
    for root in &roots {
        if let Err(e) = register(&api, installation, root).await {
            log::warn!("{e}");
        }
    }
    let roots = Arc::new(roots);
    let base = format!("/v1/worker-pools/installations/{installation}/folder-reads");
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
                "folder read lease failed with HTTP {}",
                res.status()
            );
            Ok(Some(serde_json::from_slice::<Lease>(&capped(res).await?)?))
        };
        let next = tokio::select! {_ = stop.cancelled() => return, r = leased => r};
        let outcome = match next {
            Ok(Some(lease)) => answer(&api, &base, roots.clone(), lease).await,
            Ok(None) => continue,
            Err(e) => Err(e),
        };
        if let Err(e) = outcome {
            log::warn!("folder reads: {e}");
            tokio::select! {_ = stop.cancelled() => return, _ = tokio::time::sleep(Duration::from_secs(5)) => {}}
        }
    }
}
