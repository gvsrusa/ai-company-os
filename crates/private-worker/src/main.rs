mod cli_inventory;
mod client;
mod config;
mod file_duplicates;
mod folder_batches;
mod folder_intake;
mod folder_reads;
mod git_index;
mod gateway_transport;
mod installation;
mod logger;
mod reports;
mod worker;
use aicos_stop_reports::Store;
use aicos_worker_execution::{Executor, http_client};
use anyhow::Result;
use axum::{Json, Router, extract::State, http::StatusCode, routing::get};
use client::Platform;
use config::Config;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
    task::JoinSet,
};
use tokio_util::sync::CancellationToken;

async fn health(State(stopping): State<CancellationToken>) -> (StatusCode, Json<Value>) {
    if stopping.is_cancelled() {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"status":"stopping"})),
        )
    } else {
        (StatusCode::OK, Json(json!({"status":"ok"})))
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let config = Arc::new(Config::load()?);
    let folders = folder_reads::configured()?;
    let write_back = folder_batches::enabled()?;
    logger::init(&config.log);
    let http = http_client()?;
    let installation = match &config.identity {
        Some(path) => installation::Installation::load_or_enroll(&config, &http, path)
            .await?
            .map(Arc::new),
        None => None,
    };
    match &installation {
        Some(i) => log::info!("authenticating as installation {}", i.id),
        None => log::warn!("authenticating every call with the shared pool token"),
    }
    let api = Platform {
        config: config.clone(),
        http: http.clone(),
        revoked: CancellationToken::new(),
        installation,
    };
    let identity = api.heartbeat().await?;
    // ADR-0220: an installation reports its CLI inventory at the heartbeat's scheduling point.
    let inventory = cli_inventory::Inventory::from_env()?;
    // ADR-0241: claim a carried gateway pairing text once; reconnect paired routes from the tick.
    let gateways = gateway_transport::Gateways::new(Duration::from_secs(300));
    if let Ok(text) = std::env::var("AICOS_GATEWAY_PAIRING") {
        let pairing = gateway_transport::Pairing::parse(&text)?;
        let api = api.clone();
        tokio::spawn(async move {
            match gateway_transport::claim(&api, &pairing).await {
                Ok(_) => log::info!("gateway {} paired", pairing.endpoint),
                Err(e) => log::warn!("gateway pairing failed: {e:#}"),
            }
        });
    }
    let leasing = CancellationToken::new();
    let stop = CancellationToken::new();
    let endpoint = TcpListener::bind(("127.0.0.1", config.port)).await?;
    let health_service = Router::new()
        .route("/health/live", get(health))
        .fallback(|State(stopping): State<CancellationToken>| async move {
            let (_, body) = health(State(stopping)).await;
            (StatusCode::NOT_FOUND, body)
        })
        .with_state(leasing.clone());
    let server = tokio::spawn(
        axum::serve(endpoint, health_service)
            .with_graceful_shutdown(stop.clone().cancelled_owned())
            .into_future(),
    );
    let executor = Arc::new(Executor {
        http,
        tenant: identity.tenant_id.to_string(),
        ollama_url: config.ollama.clone(),
        allow_loopback: config.loopback,
        scripted: config.scripted.clone(),
        output_cap: config.output_cap,
        runners: config.runners.clone(),
        workspace_root: std::env::temp_dir().join("aicos-workspaces"),
        retirements: Arc::new(std::sync::Mutex::new(identity.retired_runtimes.clone())),
    });
    let reports = reports::Reports {
        store: Arc::new(Store {
            dir: config.state.clone(),
            platform: config.api.origin().ascii_serialization(),
            pool_id: identity.pool_id.to_string(),
        }),
        platform: api.clone(),
        stop: stop.clone(),
    };
    reports.resume().await;
    let worker = worker::Worker {
        api: api.clone(),
        executor,
        reports,
        leasing: leasing.clone(),
        stop: stop.clone(),
        renew_every: Duration::from_secs(20),
    };
    let mut loops = JoinSet::new();
    for _ in 0..config.concurrency {
        loops.spawn(worker.clone().run());
    }
    // ADR-0226: a dedicated host also stages and publishes reviewed batches on writable roots.
    let batch_task = folders
        .clone()
        .filter(|_| write_back)
        .map(|roots| tokio::spawn(folder_batches::serve(api.clone(), roots, leasing.clone())));
    // ADR-0219 addendum (09b): report capabilities, then pin and send files for intake.
    let intake_task = folders.clone().map(|roots| {
        let (api, stop) = (api.clone(), leasing.clone());
        tokio::spawn(async move {
            if let Err(e) = folder_intake::report_capabilities(&api, write_back).await {
                log::warn!("folder capabilities were not reported: {e}");
            }
            folder_intake::serve(api, roots, stop).await;
        })
    });
    // Cowork 10b: hash granted roots to find identical copies (read-only).
    let duplicates_task = folders
        .clone()
        .map(|roots| tokio::spawn(file_duplicates::serve(api.clone(), roots, leasing.clone())));
    // Cowork 10c: inspect granted Git worktrees and change one index as reviewed.
    let git_task = folders
        .clone()
        .map(|roots| tokio::spawn(git_index::serve(api.clone(), roots, leasing.clone())));
    let folder_task =
        folders.map(|roots| tokio::spawn(folder_reads::serve(api.clone(), roots, leasing.clone())));
    let heartbeat = tokio::spawn({
        let worker = worker.clone();
        async move {
            loop {
                tokio::select! {_=worker.leasing.cancelled()=>return,_=tokio::time::sleep(worker.api.config.heartbeat)=>{}}
                match worker.api.heartbeat().await {
                    // ADR-0204: the latest retirements apply to every job started from now on.
                    Ok(identity) => {
                        if let Some(inventory) = &inventory {
                            inventory.tick(&worker.api);
                        }
                        gateways.tick(&worker.api);
                        *worker
                            .executor
                            .retirements
                            .lock()
                            .unwrap_or_else(|e| e.into_inner()) = identity.retired_runtimes;
                    }
                    Err(_) => log::warn!("heartbeat failed; will retry"),
                }
            }
        }
    });
    let mut term = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    log::info!("private worker started for pool {}", identity.pool_id);
    tokio::select! {_=api.revoked.cancelled()=>{},_=term.recv()=>{},_=interrupt.recv()=>{}}
    leasing.cancel();
    if api.revoked.is_cancelled() {
        if api.installation.is_some() {
            log::error!(
                "installation credential rejected (installation or pool revoked); stopping"
            );
        } else {
            log::error!("pool token rejected; stopping");
        }
        stop.cancel();
    }
    let drain = async { while loops.join_next().await.is_some() {} };
    tokio::select! {_=drain=>{},_=tokio::time::sleep(Duration::from_secs(5))=>{},_=term.recv()=>std::process::exit(1),_=interrupt.recv()=>std::process::exit(1)}
    stop.cancel();
    while loops.join_next().await.is_some() {}
    heartbeat.abort();
    if let Some(t) = folder_task {
        t.abort();
    }
    if let Some(t) = batch_task {
        t.abort();
    }
    if let Some(t) = intake_task {
        t.abort();
    }
    if let Some(t) = duplicates_task {
        t.abort();
    }
    if let Some(t) = git_task {
        t.abort();
    }
    server.await??;
    log::info!("private worker stopped");
    Ok(())
}
