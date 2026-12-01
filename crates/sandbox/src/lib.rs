pub mod report;
pub mod runtime;

use anyhow::{Context, Result, anyhow, ensure};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, env, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    sync::oneshot,
    time::{Instant, sleep, timeout},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    workspace_dir: String,
    argv: Vec<String>,
    image: String,
    #[serde(default)]
    env: BTreeMap<String, String>,
    timeout_ms: Option<u64>,
    memory_mb: Option<u64>,
    cpus: Option<f64>,
    /// ADR-0204: the OCI runtime the container engine must use (`--runtime`), when configured.
    #[serde(default)]
    runtime: Option<String>,
}

#[derive(Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Outcome {
    Completed {
        exit_code: Option<i32>,
        stdout: String,
        stderr: String,
        timed_out: bool,
        duration_ms: u128,
    },
    Aborted {
        container: String,
    },
}

fn pinned(image: &str) -> bool {
    let Some((tagged, digest)) = image.split_once("@sha256:") else {
        return false;
    };
    let Some((repo, tag)) = tagged.split_once(':') else {
        return false;
    };
    !tag.is_empty()
        && repo.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && repo
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"._/-".contains(&c))
        && tag
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        && digest.len() == 64
        && digest
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

impl Request {
    fn docker_args(&self, name: &str) -> Result<Vec<String>> {
        ensure!(
            pinned(&self.image),
            "the sandbox image must be pinned by digest"
        );
        ensure!(
            Path::new(&self.workspace_dir).is_absolute()
                && !self.workspace_dir.contains([':', '\0']),
            "invalid workspace directory"
        );
        let memory = format!("{}m", self.memory_mb.unwrap_or(512));
        let cpu_count = self.cpus.unwrap_or(1.0);
        ensure!(
            self.memory_mb != Some(0) && cpu_count.is_finite() && cpu_count > 0.0,
            "invalid sandbox resource limit"
        );
        let cpus = cpu_count.to_string();
        if let Some(r) = &self.runtime {
            ensure!(runtime::valid_name(r), "invalid sandbox runtime");
        }
        let mut args = [
            "run",
            "--rm",
            "--name",
            name,
            "--network",
            "none",
            "--read-only",
            "--tmpfs",
            "/tmp:rw,nosuid,nodev,size=64m",
            "--user",
            "1000:1000",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--pids-limit",
            "128",
            "--memory",
            &memory,
            "--memory-swap",
            &memory,
            "--cpus",
            &cpus,
            "--env",
            "HOME=/tmp",
            "--env",
            "NODE_OPTIONS=",
        ]
        .map(str::to_owned)
        .to_vec();
        if let Some(r) = &self.runtime {
            args.extend(["--runtime".into(), r.clone()]);
        }
        for (k, v) in &self.env {
            ensure!(
                k.starts_with(|c: char| c.is_ascii_uppercase())
                    && k.len() <= 64
                    && k.bytes()
                        .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
                    && !v.contains(['\0', '\n']),
                "invalid sandbox variable {k}"
            );
            args.extend(["--env".into(), format!("{k}={v}")]);
        }
        args.extend([
            "-v".into(),
            format!("{}:/workspace:rw", self.workspace_dir),
            "-w".into(),
            "/workspace".into(),
            self.image.clone(),
        ]);
        args.extend_from_slice(&self.argv);
        Ok(args)
    }
}

pub(crate) fn docker() -> Command {
    let mut command = Command::new("docker");
    command
        .env_clear()
        .env("PATH", env::var_os("PATH").unwrap_or_default())
        .env("HOME", env::var_os("HOME").unwrap_or_default())
        .kill_on_drop(true)
        .stdin(Stdio::null());
    command
}

// Drain both pipes through EOF so a noisy job cannot block its own exit.
// JavaScript clients historically limit each stream to 200,000 UTF-16 units.
async fn capture(mut stream: impl AsyncRead + Unpin) -> Result<String> {
    const LIMIT: usize = 200_000;
    let mut bytes = Vec::new();
    let mut buf = [0; 8192];
    loop {
        let count = stream.read(&mut buf).await?;
        if count == 0 {
            break;
        }
        let take = count.min((4 * LIMIT) - bytes.len());
        bytes.extend_from_slice(&buf[..take]);
    }
    let mut units = 0;
    Ok(String::from_utf8_lossy(&bytes)
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= LIMIT
        })
        .collect())
}

async fn remove(name: &str) -> Result<()> {
    let output = timeout(
        Duration::from_secs(5),
        docker().args(["rm", "-f", name]).output(),
    )
    .await??;
    ensure!(
        output.status.success()
            || String::from_utf8_lossy(&output.stderr).contains("No such container"),
        "docker could not confirm sandbox removal"
    );
    Ok(())
}

pub async fn run(req: Request, mut cancel: oneshot::Receiver<()>) -> Result<Outcome> {
    let started = Instant::now();
    let mut id = [0; 8];
    SystemRandom::new()
        .fill(&mut id)
        .map_err(|_| anyhow!("no entropy for container name"))?;
    let name = format!("aicos-sbx-{:016x}", u64::from_be_bytes(id));
    let args = req.docker_args(&name)?;
    let mut child = docker()
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("starting docker sandbox")?;
    let out = tokio::spawn(capture(child.stdout.take().context("missing stdout")?));
    let err = tokio::spawn(capture(child.stderr.take().context("missing stderr")?));
    let deadline = Duration::from_millis(req.timeout_ms.unwrap_or(60_000));
    let mut aborted = false;
    let mut timed_out = false;
    let finished = tokio::select! {
        biased;
        _ = &mut cancel => { aborted = true; None },
        status = child.wait() => Some(status?),
        _ = sleep(deadline) => { timed_out = true; None },
    };
    let status = match finished {
        Some(status) => status,
        None => {
            // The first removal can race container creation. Keep trying until the
            // run client exits, then remove once more to confirm daemon state.
            let stop = async {
                loop {
                    remove(&name).await?;
                    if let Ok(status) = timeout(Duration::from_millis(250), child.wait()).await {
                        return Ok::<_, anyhow::Error>(status?);
                    }
                }
            };
            let status = match timeout(Duration::from_secs(15), stop).await {
                Ok(Ok(status)) => status,
                failure => {
                    child.kill().await.ok();
                    remove(&name).await?;
                    return Err(anyhow!(
                        "sandbox shutdown could not be confirmed: {failure:?}"
                    ));
                }
            };
            remove(&name).await?;
            status
        }
    };
    if aborted || cancel.try_recv().is_ok() {
        return Ok(Outcome::Aborted { container: name });
    }
    Ok(Outcome::Completed {
        exit_code: status.code(),
        stdout: out.await??,
        stderr: err.await??,
        timed_out,
        duration_ms: started.elapsed().as_millis(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_pinned_images_and_isolated_docker_arguments() {
        let image = format!("node:24@sha256:{}", "a".repeat(64));
        let mut req: Request = serde_json::from_value(
            serde_json::json!({"argv":["node","--test"], "image": image,"workspaceDir":"/w"}),
        )
        .unwrap();
        let args = req.docker_args("sandbox").unwrap();
        for pair in [
            ["--network", "none"],
            ["--user", "1000:1000"],
            ["--cap-drop", "ALL"],
            ["--security-opt", "no-new-privileges"],
            ["--pids-limit", "128"],
            ["-v", "/w:/workspace:rw"],
        ] {
            assert!(args.windows(2).any(|w| w == pair));
        }
        assert!(args.iter().any(|a| a == "--read-only"));
        assert_eq!(args.iter().filter(|a| *a == "-v").count(), 1);
        assert!(
            !args
                .iter()
                .any(|a| a.contains("docker.sock") || a == "--privileged")
        );
        req.env.insert("INVALID-NAME".into(), "x".into());
        assert!(req.docker_args("sandbox").is_err());
        req.env.clear();
        req.runtime = Some("runsc".into());
        let args = req.docker_args("sandbox").unwrap();
        assert!(args.windows(2).any(|w| w == ["--runtime", "runsc"]));
        req.runtime = Some("runsc --privileged".into());
        assert!(req.docker_args("sandbox").is_err());
        req.runtime = None;
        req.image = "node:latest".into();
        assert!(req.docker_args("sandbox").is_err());
    }
}
