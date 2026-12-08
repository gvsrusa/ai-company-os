//! ADR-0220 (Cowork slice 11): which CLI agents this installation's host has, found by a fixed
//! catalog of allowlisted, metadata-only probes and reported with the installation's own
//! credential. Each probe resolves one fixed executable name on the worker's `PATH`, runs it with
//! a fixed argument vector (`--version`), a cleared environment (only `PATH`, an empty
//! throw-away `HOME`, `NO_COLOR`, `TERM=dumb`), no stdin, a timeout and a bounded stdout, and
//! keeps only the parsed version, a bounded status and the SHA-256 of the executable's contents.
//! Raw output, environment, paths and credentials are discarded after parsing. Detecting a
//! binary is not certifying it: the report cannot claim certification or eligibility, and
//! nothing here starts or enables an agent (ADR-0045).
use crate::client::Platform;
use anyhow::{Context, Result, ensure};
use reqwest::StatusCode;
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env,
    ffi::OsString,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicI64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{io::AsyncReadExt, process::Command, time::Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Detected,
    Missing,
    TimedOut,
    UnsupportedProbe,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Failure {
    NonZeroExit,
    UnrecognizedOutput,
    OutputTooLarge,
    NotExecutable,
    SpawnFailed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    pub probe: &'static str,
    pub status: Status,
    pub version: Option<String>,
    pub executable_sha256: Option<String>,
    pub failure: Option<Failure>,
}

impl Observation {
    fn of(probe: &'static str, status: Status) -> Self {
        Self {
            probe,
            status,
            version: None,
            executable_sha256: None,
            failure: None,
        }
    }
}

/// One catalog entry. `invocation: None` ships no enabled probe: its executable or a
/// metadata-only invocation is not known, so nothing is run and it reports `unsupportedProbe`.
pub struct Probe {
    pub id: &'static str,
    pub invocation: Option<(&'static str, &'static [&'static str])>,
    /// The exact single-line output format of the product's version command.
    parse: fn(&str) -> Option<&str>,
}

/// `MAJOR.MINOR.PATCH`, optionally followed by `-pre` / `+build` (letters, digits, `.+-`), at
/// most 64 characters; the whole string.
pub fn semver(s: &str) -> Option<&str> {
    if s.is_empty() || s.len() > 64 {
        return None;
    }
    let (core, rest) = match s.find(['-', '+']) {
        Some(i) => (&s[..i], &s[i..]),
        None => (s, ""),
    };
    let parts: Vec<&str> = core.split('.').collect();
    let numeric = parts.len() == 3
        && parts
            .iter()
            .all(|p| (1..=9).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()));
    let suffix = rest.is_empty()
        || rest.len() > 1
            && rest[1..]
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b));
    (numeric && suffix).then_some(s)
}

fn claude_code(line: &str) -> Option<&str> {
    line.strip_suffix(" (Claude Code)").and_then(semver)
}
fn codex(line: &str) -> Option<&str> {
    line.strip_prefix("codex-cli ").and_then(semver)
}
fn gemini_cli(line: &str) -> Option<&str> {
    semver(line)
}
fn none(_: &str) -> Option<&str> {
    None
}

/// The fixed catalog (`CLI_PROBE_IDS` in the contracts), in report order. Claude Code, Codex and
/// Gemini CLI print one version line for `--version` and change nothing. No metadata-only
/// invocation is established for Hermes or OpenClaw, so their probes are not enabled.
pub const CATALOG: [Probe; 5] = [
    Probe {
        id: "claude_code",
        invocation: Some(("claude", &["--version"])),
        parse: claude_code,
    },
    Probe {
        id: "codex",
        invocation: Some(("codex", &["--version"])),
        parse: codex,
    },
    Probe {
        id: "gemini_cli",
        invocation: Some(("gemini", &["--version"])),
        parse: gemini_cli,
    },
    Probe {
        id: "hermes",
        invocation: None,
        parse: none,
    },
    Probe {
        id: "openclaw",
        invocation: None,
        parse: none,
    },
];

/// The single printable-ASCII line a version command printed, or `None` for anything else
/// (several lines, control characters such as terminal escapes, or bytes that are not ASCII).
fn single_line(out: &[u8]) -> Option<&str> {
    let s = std::str::from_utf8(out).ok()?;
    let s = s.strip_suffix('\n').unwrap_or(s);
    let s = s.strip_suffix('\r').unwrap_or(s);
    (!s.is_empty() && s.bytes().all(|b| (0x20..0x7f).contains(&b))).then_some(s)
}

type FingerprintKey = (PathBuf, u64, Option<SystemTime>);

pub struct Prober {
    /// Where executables are looked up (the worker's own `PATH`).
    search: Vec<PathBuf>,
    /// The `PATH` a probe sees (interpreters such as `node` for script launchers).
    child_path: OsString,
    timeout: Duration,
    max_output: usize,
    fingerprints: Mutex<HashMap<FingerprintKey, String>>,
}

enum Run {
    Output(Vec<u8>),
    TimedOut,
    Failed(Failure),
}

impl Prober {
    pub fn new(path: OsString, timeout: Duration, max_output: usize) -> Self {
        Self {
            search: env::split_paths(&path)
                .filter(|p| p.is_absolute())
                .collect(),
            child_path: path,
            timeout,
            max_output,
            fingerprints: Mutex::default(),
        }
    }

    /// The first `name` on the search path: a regular file (after links), and whether it is
    /// executable.
    fn resolve(&self, name: &str) -> Option<(PathBuf, bool)> {
        self.search.iter().find_map(|dir| {
            let file = dir.join(name).canonicalize().ok()?;
            let meta = std::fs::metadata(&file).ok()?;
            if !meta.is_file() {
                return None;
            }
            #[cfg(unix)]
            let executable = {
                use std::os::unix::fs::PermissionsExt;
                meta.permissions().mode() & 0o111 != 0
            };
            #[cfg(not(unix))]
            let executable = true;
            Some((file, executable))
        })
    }

    /// SHA-256 of the executable's contents, cached until its size or modification time changes.
    async fn fingerprint(&self, file: &Path) -> Option<String> {
        let meta = tokio::fs::metadata(file).await.ok()?;
        let key = (file.to_owned(), meta.len(), meta.modified().ok());
        if let Some(found) = self
            .fingerprints
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
        {
            return Some(found.clone());
        }
        let path = file.to_owned();
        let digest = tokio::task::spawn_blocking(move || -> std::io::Result<String> {
            use std::io::Read;
            let mut f = std::fs::File::open(path)?;
            let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
            let mut buf = vec![0u8; 1 << 16];
            loop {
                let n = f.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                ctx.update(&buf[..n]);
            }
            let hex: String = ctx
                .finish()
                .as_ref()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            Ok(format!("sha256:{hex}"))
        })
        .await
        .ok()?
        .ok()?;
        let mut cache = self.fingerprints.lock().unwrap_or_else(|e| e.into_inner());
        cache.retain(|(p, ..), _| p != file);
        cache.insert(key, digest.clone());
        Some(digest)
    }

    async fn run(&self, file: &Path, args: &[&str]) -> Run {
        let home = env::temp_dir().join(format!("aicos-cli-probe-{}", uuid::Uuid::new_v4()));
        if std::fs::create_dir(&home).is_err() {
            return Run::Failed(Failure::SpawnFailed);
        }
        let result = self.run_in(file, args, &home).await;
        let _ = std::fs::remove_dir_all(&home);
        result
    }

    async fn run_in(&self, file: &Path, args: &[&str], home: &Path) -> Run {
        let spawned = Command::new(file)
            .args(args)
            .env_clear()
            .env("PATH", &self.child_path)
            .env("HOME", home)
            .env("NO_COLOR", "1")
            .env("TERM", "dumb")
            .current_dir(home)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn();
        let mut child = match spawned {
            Ok(c) => c,
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                return Run::Failed(Failure::NotExecutable);
            }
            Err(_) => return Run::Failed(Failure::SpawnFailed),
        };
        let Some(stdout) = child.stdout.take() else {
            return Run::Failed(Failure::SpawnFailed);
        };
        let limit = self.max_output;
        let work = async {
            let mut out = Vec::new();
            stdout
                .take(limit as u64 + 1)
                .read_to_end(&mut out)
                .await
                .ok()?;
            if out.len() > limit {
                return Some(Run::Failed(Failure::OutputTooLarge));
            }
            let status = child.wait().await.ok()?;
            Some(if status.success() {
                Run::Output(out)
            } else {
                Run::Failed(Failure::NonZeroExit)
            })
        };
        let outcome = match tokio::time::timeout(self.timeout, work).await {
            Ok(Some(run)) => run,
            Ok(None) => Run::Failed(Failure::SpawnFailed),
            Err(_) => Run::TimedOut,
        };
        let _ = child.start_kill();
        let _ = child.wait().await;
        outcome
    }

    pub async fn observe(&self, probe: &Probe) -> Observation {
        let Some((name, args)) = probe.invocation else {
            return Observation::of(probe.id, Status::UnsupportedProbe);
        };
        let Some((file, executable)) = self.resolve(name) else {
            return Observation::of(probe.id, Status::Missing);
        };
        let failed = |failure, sha| Observation {
            failure: Some(failure),
            executable_sha256: sha,
            ..Observation::of(probe.id, Status::Failed)
        };
        let sha = self.fingerprint(&file).await;
        if !executable {
            return failed(Failure::NotExecutable, sha);
        }
        let Some(sha) = sha else {
            return failed(Failure::SpawnFailed, None);
        };
        match self.run(&file, args).await {
            Run::Output(out) => match single_line(&out).and_then(probe.parse) {
                Some(version) => Observation {
                    version: Some(version.to_owned()),
                    executable_sha256: Some(sha),
                    ..Observation::of(probe.id, Status::Detected)
                },
                None => failed(Failure::UnrecognizedOutput, Some(sha)),
            },
            Run::TimedOut => Observation {
                executable_sha256: Some(sha),
                ..Observation::of(probe.id, Status::TimedOut)
            },
            Run::Failed(f) => failed(f, Some(sha)),
        }
    }

    /// Every catalog entry, in order.
    pub async fn inventory(&self) -> Vec<Observation> {
        let mut out = Vec::with_capacity(CATALOG.len());
        for probe in &CATALOG {
            out.push(self.observe(probe).await);
        }
        out
    }
}

/// The report body (`CliInventoryReport`): no path, output, environment or credential.
pub fn report_body(
    report_id: uuid::Uuid,
    sequence: i64,
    observed_at: chrono::DateTime<chrono::Utc>,
    expires_in: u64,
    observations: &[Observation],
) -> Value {
    json!({
        "reportId": report_id,
        "sequence": sequence,
        "observedAt": observed_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "expiresInSeconds": expires_in,
        "observations": observations,
    })
}

/// When and how this installation reports its CLI inventory.
pub struct Inventory {
    prober: Prober,
    every: Duration,
    expires_in: u64,
    last: Mutex<Option<Instant>>,
    running: AtomicBool,
    /// The platform has no inventory endpoint (an older release): stop asking.
    unsupported: AtomicBool,
    sequence: AtomicI64,
}

impl Inventory {
    /// `PRIVATE_POOL_CLI_INVENTORY` (`true` by default) and `PRIVATE_POOL_CLI_INVENTORY_SECONDS`
    /// (600 by default, 60–3600). A report stays current for three intervals, at most an hour.
    pub fn from_env() -> Result<Option<Arc<Self>>> {
        let on = env::var("PRIVATE_POOL_CLI_INVENTORY").unwrap_or_else(|_| "true".into());
        ensure!(
            matches!(on.as_str(), "true" | "false"),
            "invalid PRIVATE_POOL_CLI_INVENTORY"
        );
        if on == "false" {
            return Ok(None);
        }
        let seconds: u64 = env::var("PRIVATE_POOL_CLI_INVENTORY_SECONDS")
            .unwrap_or_else(|_| "600".into())
            .trim()
            .parse()
            .context("PRIVATE_POOL_CLI_INVENTORY_SECONDS must be an integer")?;
        ensure!(
            (60..=3600).contains(&seconds),
            "PRIVATE_POOL_CLI_INVENTORY_SECONDS must be between 60 and 3600"
        );
        let path = env::var_os("PATH").unwrap_or_default();
        Ok(Some(Arc::new(Self::new(
            Prober::new(path, Duration::from_secs(5), 4096),
            Duration::from_secs(seconds),
        ))))
    }

    pub fn new(prober: Prober, every: Duration) -> Self {
        Self {
            prober,
            every,
            expires_in: (every.as_secs() * 3).clamp(60, 3600),
            last: Mutex::new(None),
            running: AtomicBool::new(false),
            unsupported: AtomicBool::new(false),
            sequence: AtomicI64::new(0),
        }
    }

    /// Strictly increasing across reports and restarts (milliseconds since the epoch, or one
    /// more than the previous report when the clock went back).
    fn next_sequence(&self) -> i64 {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(1, |d| d.as_millis() as i64)
            .max(1);
        let mut prev = self.sequence.load(Ordering::SeqCst);
        loop {
            let next = now.max(prev + 1);
            match self
                .sequence
                .compare_exchange(prev, next, Ordering::SeqCst, Ordering::SeqCst)
            {
                Ok(_) => return next,
                Err(p) => prev = p,
            }
        }
    }

    /// Called at the heartbeat's scheduling point: start one report in the background when one
    /// is due and none is in flight. Only an installation reports; the heartbeat never waits.
    pub fn tick(self: &Arc<Self>, api: &Platform) {
        if api.installation.is_none() || self.unsupported.load(Ordering::SeqCst) {
            return;
        }
        {
            let last = self.last.lock().unwrap_or_else(|e| e.into_inner());
            if last.is_some_and(|t| t.elapsed() < self.every) {
                return;
            }
        }
        if self.running.swap(true, Ordering::SeqCst) {
            return;
        }
        *self.last.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
        let (me, api) = (self.clone(), api.clone());
        tokio::spawn(async move {
            if let Err(e) = me.report(&api).await {
                log::warn!("CLI inventory report failed; will retry: {e:#}");
            }
            me.running.store(false, Ordering::SeqCst);
        });
    }

    pub async fn report(&self, api: &Platform) -> Result<()> {
        let Some(installation) = &api.installation else {
            return Ok(());
        };
        let observations = self.prober.inventory().await;
        let body = report_body(
            uuid::Uuid::new_v4(),
            self.next_sequence(),
            chrono::Utc::now(),
            self.expires_in,
            &observations,
        );
        let res = api
            .post(
                &format!(
                    "/v1/worker-pools/installations/{}/cli-inventory",
                    installation.id
                ),
                &body,
                10,
            )
            .await?;
        match res.status() {
            s if s.is_success() => Ok(()),
            StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED => {
                log::info!("the platform does not accept CLI inventory reports; not reporting");
                self.unsupported.store(true, Ordering::SeqCst);
                Ok(())
            }
            s => anyhow::bail!("CLI inventory report refused with HTTP {s}"),
        }
    }
}

#[cfg(test)]
#[path = "cli_inventory_tests.rs"]
mod tests;
