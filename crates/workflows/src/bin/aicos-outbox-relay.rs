use aicos_workflows::relay::{self, Relay};
use anyhow::{Result, ensure};
use tokio::sync::watch;

#[tokio::main]
async fn main() -> Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--once") {
        ensure!(
            std::env::args().len() == 2,
            "Unexpected arguments after --once"
        );
        let mut relay = Relay::from_env().await?;
        println!("{}", serde_json::to_string(&relay.run_once().await?)?);
        return Ok(());
    }
    ensure!(
        std::env::args().len() == 1,
        "Usage: aicos-outbox-relay [--once]"
    );
    let (stop, signal) = watch::channel(false);
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let run = relay::run(signal);
    tokio::pin!(run);
    tokio::select! {
        result = &mut run => return result,
        _ = tokio::signal::ctrl_c() => {},
        _ = terminate.recv() => {},
    }
    stop.send_replace(true);
    run.await
}
