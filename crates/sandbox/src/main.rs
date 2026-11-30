use aicos_sandbox::{Request, run};
use anyhow::{Result, ensure};
use std::io::{self, BufRead, Read};
use tokio::sync::oneshot;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let mut input = io::BufReader::new(io::stdin());
    let mut line = String::new();
    const MAX_REQUEST: u64 = 1024 * 1024;
    input.by_ref().take(MAX_REQUEST).read_line(&mut line)?;
    ensure!(line.ends_with('\n'), "incomplete sandbox request");
    let req: Request = serde_json::from_str(&line)?;
    let (cancel, rx) = oneshot::channel();
    // Parent process death closes stdin just like an explicit lease cancellation.
    // A detached OS thread lets normal process exit without waiting for input.
    std::thread::spawn(move || {
        let _ = input.read(&mut [0]);
        let _ = cancel.send(());
    });
    serde_json::to_writer(io::stdout().lock(), &run(req, rx).await?)?;
    Ok(())
}
