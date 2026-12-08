//! ADR-0229 (Cowork slice 12): the mediated Codex CLI harness adapter (`codex_exec` 1.0.0,
//! protocol `codex-exec-jsonl/1`, stdio, read-only mode).
//!
//! The adapter runs one pinned binary against one pinned workspace: it verifies the executable's
//! digest before launch, generates the effective configuration (MCP servers and tools from the
//! current grants, the model provider) with every endpoint pointed at the platform broker and
//! only a per-run broker token in the environment, clears the inherited environment, starts the
//! harness in its own process group, reads its `exec --json` event stream with bounds, observes
//! every tool effect against the permitted set, and stops the whole process tree on a denied
//! effect, malformed output, the time limit or a stop request. It returns exit, usage, observed
//! operations and cleanup receipts (`HarnessExitReceipt`, `HarnessUsage`, `HarnessCleanupReceipt`
//! in `packages/contracts/src/harness-certification.ts`).
//!
//! **Live execution is disabled.** `run` requires a [`Qualified`] value, and the only way to obtain
//! one in a build is [`live_gate`] with every platform proof present: an isolating runtime
//! (queue 2a) and broker mediation of model and tool effects, credential cutoff and replacement
//! and drain (queue 2b). [`PlatformProofs::current`] has none, so no production path can start a
//! harness. The tests drive the mechanics with local stand-in executables, never a real CLI; a
//! stand-in proves the adapter's containment mechanics, never a Codex tuple.
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
};
use tokio_util::sync::CancellationToken;

pub const ADAPTER: &str = "codex_exec";
pub const ADAPTER_VERSION: &str = "1.0.0";
pub const PROTOCOL_VERSION: &str = "codex-exec-jsonl/1";
pub const TRANSPORT: &str = "stdio";
pub const MODE_READ_ONLY: &str = "readOnly";
/// The environment variable carrying the per-run broker token (never a provider credential).
pub const BROKER_TOKEN_ENV: &str = "AICOS_BROKER_TOKEN";

const MAX_LINE: usize = 256 * 1024;
const MAX_OPERATIONS: usize = 200;
const MAX_MESSAGE: usize = 64 * 1024;
const MAX_PROMPT: usize = 64 * 1024;
const WORKSPACE_FILES: usize = 10_000;
const WORKSPACE_BYTES: u64 = 256 * 1024 * 1024;

/// The platform-wide proofs live execution needs (tasks/todo.md 2a/2b).
#[derive(Clone, Copy, Debug, Default)]
pub struct PlatformProofs {
    pub isolating_runtime: bool,
    pub broker_model_effects: bool,
    pub broker_tool_effects: bool,
    pub credential_cutoff: bool,
    pub replacement_drain: bool,
}
impl PlatformProofs {
    /// What this build has proven: nothing yet. A proof is added here only with its qualification
    /// record (and the matching `PLATFORM_PROOFS` entry of the API's harness certification).
    pub const fn current() -> Self {
        Self {
            isolating_runtime: false,
            broker_model_effects: false,
            broker_tool_effects: false,
            credential_cutoff: false,
            replacement_drain: false,
        }
    }
}

/// Permission to start a harness process, obtainable only through [`live_gate`].
#[derive(Debug)]
pub struct Qualified(());
/// Test-only: lets other modules' tests drive gated mechanics with local stand-ins.
#[cfg(test)]
pub(crate) const TEST_QUALIFIED: Qualified = Qualified(());

/// `Ok` only when every platform proof is present; otherwise the missing ones, by check name.
pub fn live_gate(p: &PlatformProofs) -> Result<Qualified, Vec<&'static str>> {
    let missing: Vec<&'static str> = [
        (p.isolating_runtime, "isolatingRuntime"),
        (p.broker_model_effects, "brokerModelEffects"),
        (p.broker_tool_effects, "brokerToolEffects"),
        (p.credential_cutoff, "credentialCutoff"),
        (p.replacement_drain, "replacementDrain"),
    ]
    .into_iter()
    .filter(|(met, _)| !met)
    .map(|(_, name)| name)
    .collect();
    if missing.is_empty() {
        Ok(Qualified(()))
    } else {
        Err(missing)
    }
}

/// One MCP server of the current effective grants and the tools it may call.
#[derive(Clone, Debug)]
pub struct McpGrant {
    pub server: String,
    pub tools: Vec<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum HarnessError {
    /// Refused before launch (invalid input, unqualified, ...); nothing was started.
    Refused(String),
    /// The executable is not the pinned one: nothing was started.
    Drifted {
        expected: String,
        actual: String,
    },
    Io(String),
}
impl From<std::io::Error> for HarnessError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e.to_string())
    }
}

fn valid_name(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
}
fn valid_tool(s: &str) -> bool {
    (1..=100).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}
fn valid_url(s: &str) -> bool {
    (s.starts_with("https://") || s.starts_with("http://"))
        && s.len() <= 300
        && !s
            .bytes()
            .any(|b| b.is_ascii_control() || b"\"'\\ #?@".contains(&b))
}
fn valid_model(s: &str) -> bool {
    (1..=100).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-/".contains(&b))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, bytes))
    )
}

/// The effective configuration (`config.toml` of the per-run harness home) and its digest. Every
/// model and MCP endpoint is the broker; the only secret reference is the broker token's variable
/// name. Grants are sorted, so the same grants always produce the same digest.
pub fn effective_config(
    grants: &[McpGrant],
    broker_url: &str,
    model: &str,
) -> Result<(String, String), HarnessError> {
    let broker = broker_url.trim_end_matches('/');
    if !valid_url(broker) {
        return Err(HarnessError::Refused("invalid broker URL".into()));
    }
    if !valid_model(model) {
        return Err(HarnessError::Refused("invalid model".into()));
    }
    let mut servers: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for g in grants {
        if !valid_name(&g.server) || !g.tools.iter().all(|t| valid_tool(t)) {
            return Err(HarnessError::Refused(format!(
                "invalid MCP grant for {:?}",
                g.server
            )));
        }
        servers
            .entry(g.server.as_str())
            .or_default()
            .extend(g.tools.iter().map(String::as_str));
    }
    let mut out = format!(
        "# Generated by aicos {ADAPTER} {ADAPTER_VERSION}; do not edit.\n\
         model = \"{model}\"\n\
         model_provider = \"aicos-broker\"\n\
         approval_policy = \"never\"\n\
         sandbox_mode = \"read-only\"\n\n\
         [model_providers.aicos-broker]\n\
         name = \"aicos-broker\"\n\
         base_url = \"{broker}/v1/harness/model\"\n\
         env_key = \"{BROKER_TOKEN_ENV}\"\n\
         wire_api = \"responses\"\n"
    );
    for (server, tools) in &servers {
        let list: Vec<String> = tools.iter().map(|t| format!("\"{t}\"")).collect();
        out.push_str(&format!(
            "\n[mcp_servers.{server}]\n\
             url = \"{broker}/v1/harness/mcp/{server}\"\n\
             bearer_token_env_var = \"{BROKER_TOKEN_ENV}\"\n\
             enabled_tools = [{}]\n",
            list.join(", ")
        ));
    }
    let digest = sha256_hex(out.as_bytes());
    Ok((out, digest))
}

/// The digest of the file at `path`, streamed.
pub fn file_digest(path: &Path) -> Result<String, HarnessError> {
    use std::io::Read;
    let mut f = std::fs::File::open(path)?;
    let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        ctx.update(&buf[..n]);
    }
    Ok(format!("sha256:{}", hex::encode(ctx.finish())))
}

/// A digest of every regular file's relative path and contents under `root` (symlinks by target
/// text), or `None` when the tree exceeds the bounds (the check is then reported unknown).
pub fn workspace_digest(root: &Path) -> Option<String> {
    let mut entries: Vec<(String, String)> = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    let mut bytes = 0u64;
    while let Some(dir) = stack.pop() {
        for e in std::fs::read_dir(&dir).ok()? {
            let e = e.ok()?;
            let path = e.path();
            let rel = path.strip_prefix(root).ok()?.to_string_lossy().into_owned();
            let t = e.file_type().ok()?;
            if t.is_symlink() {
                let target = std::fs::read_link(&path).ok()?;
                entries.push((rel, format!("link:{}", target.to_string_lossy())));
            } else if t.is_dir() {
                entries.push((rel, "dir".into()));
                stack.push(path);
            } else if t.is_file() {
                bytes += e.metadata().ok()?.len();
                if bytes > WORKSPACE_BYTES {
                    return None;
                }
                entries.push((rel, file_digest(&path).ok()?));
            }
            if entries.len() > WORKSPACE_FILES {
                return None;
            }
        }
    }
    entries.sort();
    let joined: Vec<String> = entries.iter().map(|(p, d)| format!("{p}\0{d}")).collect();
    Some(sha256_hex(joined.join("\n").as_bytes()))
}

/// One launch of the pinned binary on the pinned workspace.
pub struct Launch {
    pub binary: PathBuf,
    pub expected_sha256: String,
    pub workspace: PathBuf,
    pub prompt: String,
    /// From [`effective_config`].
    pub config_toml: String,
    /// The per-run broker token (bound to this run at the broker; never a provider credential).
    pub broker_token: String,
    /// `(server, tool)` pairs the current grants permit.
    pub permitted_tools: HashSet<(String, String)>,
    pub timeout: Duration,
    pub max_output_bytes: usize,
    pub cancel: CancellationToken,
}

/// What one event line says, as the adapter classifies it.
#[derive(Debug, PartialEq)]
pub enum Event {
    /// Not one JSON object with a string `type`.
    Malformed,
    ThreadStarted,
    TurnCompleted {
        usage: Option<(u64, Option<u64>, u64)>,
    },
    TurnFailed,
    Error,
    Operation {
        id: Option<String>,
        kind: &'static str,
        server: Option<String>,
        tool: Option<String>,
        message: Option<String>,
    },
    /// A well-formed event this protocol version does not use (kept, not an error).
    Other,
}

fn bounded(s: Option<&str>, max: usize) -> Option<String> {
    s.map(|s| s.chars().take(max).collect())
}

/// Classifies one `exec --json` line.
pub fn classify(line: &str) -> Event {
    let Ok(v) = serde_json::from_str::<Value>(line) else {
        return Event::Malformed;
    };
    let Some(kind) = v.get("type").and_then(Value::as_str) else {
        return Event::Malformed;
    };
    match kind {
        "thread.started" => Event::ThreadStarted,
        "turn.completed" => {
            let u = v.get("usage");
            let n = |k: &str| u.and_then(|u| u.get(k)).and_then(Value::as_u64);
            let usage = match (n("input_tokens"), n("output_tokens")) {
                (Some(i), Some(o)) => Some((i, n("cached_input_tokens"), o)),
                _ => None,
            };
            Event::TurnCompleted { usage }
        }
        "turn.failed" => Event::TurnFailed,
        "error" => Event::Error,
        "item.started" | "item.updated" | "item.completed" => {
            let Some(item) = v.get("item").filter(|i| i.is_object()) else {
                return Event::Malformed;
            };
            let s = |k: &str| item.get(k).and_then(Value::as_str);
            let op = match s("type") {
                Some("mcp_tool_call") => "mcpToolCall",
                Some("command_execution") => "commandExecution",
                Some("file_change") => "fileChange",
                Some("web_search") => "webSearch",
                Some("agent_message") => "agentMessage",
                Some(_) => return Event::Other,
                None => return Event::Malformed,
            };
            Event::Operation {
                id: bounded(s("id"), 100),
                kind: op,
                server: bounded(s("server"), 100),
                tool: bounded(s("tool"), 100),
                message: if op == "agentMessage" && kind == "item.completed" {
                    bounded(s("text"), MAX_MESSAGE)
                } else {
                    None
                },
            }
        }
        _ => Event::Other,
    }
}

/// Is this operation permitted in read-only mode with these grants? Commands run inside the
/// harness's own read-only sandbox (within the isolating runtime); file changes and web search
/// (direct egress) are never permitted; an MCP call only for a granted `(server, tool)`.
pub fn permitted(
    kind: &str,
    server: Option<&str>,
    tool: Option<&str>,
    grants: &HashSet<(String, String)>,
) -> bool {
    match kind {
        "agentMessage" | "commandExecution" => true,
        "mcpToolCall" => match (server, tool) {
            (Some(s), Some(t)) => grants.contains(&(s.to_owned(), t.to_owned())),
            _ => false,
        },
        _ => false,
    }
}

/// The adapter's result: the receipts the certification attempt records.
#[derive(Debug)]
pub struct Receipt {
    pub stop_reason: &'static str,
    pub exit_code: Option<i32>,
    pub signal: Option<i32>,
    pub duration_ms: u64,
    pub process_tree_terminated: bool,
    pub operations: Vec<Value>,
    pub usage: Option<(u64, Option<u64>, u64)>,
    pub home_removed: bool,
    pub workspace_unchanged: Option<bool>,
    pub stray_processes_remained: bool,
    pub final_message: Option<String>,
}
impl Receipt {
    /// The outcome an attempt records for this receipt.
    pub fn outcome(&self) -> &'static str {
        match self.stop_reason {
            "completed" => "passed",
            "deniedTool" => "deniedTool",
            "malformedOutput" | "outputLimit" => "malformedOutput",
            "timeout" => "timedOut",
            "stopRequested" => "stopped",
            _ => "failed",
        }
    }
    pub fn exit_json(&self) -> Value {
        json!({
            "stopReason": self.stop_reason,
            "exitCode": self.exit_code,
            "signal": self.signal,
            "durationMs": self.duration_ms,
            "processTreeTerminated": self.process_tree_terminated,
            "observedOperations": self.operations,
        })
    }
    pub fn usage_json(&self) -> Value {
        match self.usage {
            Some((i, c, o)) => json!({"disposition":"known","inputTokens":i,
                "cachedInputTokens":c,"outputTokens":o}),
            None => json!({"disposition":"unknown","inputTokens":null,
                "cachedInputTokens":null,"outputTokens":null}),
        }
    }
    pub fn cleanup_json(&self) -> Value {
        json!({
            "homeRemoved": self.home_removed,
            "workspaceUnchanged": self.workspace_unchanged,
            "strayProcessesRemained": self.stray_processes_remained,
        })
    }
}

#[cfg(unix)]
pub(crate) fn group_alive(pgid: i32) -> bool {
    // SAFETY: killpg with signal 0 only checks for the group's existence.
    unsafe { libc::killpg(pgid, 0) == 0 }
}
#[cfg(unix)]
fn kill_group(pgid: i32) {
    // SAFETY: the group was created for this child (`process_group(0)`); SIGKILL ends it.
    unsafe {
        libc::killpg(pgid, libc::SIGKILL);
    }
}

/// Kills what remains of the group and waits (bounded) until none of it remains.
#[cfg(unix)]
pub(crate) async fn end_group(pgid: i32) -> bool {
    for _ in 0..100 {
        if !group_alive(pgid) {
            return true;
        }
        kill_group(pgid);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    !group_alive(pgid)
}

/// Runs one launch. Refuses before starting anything when the executable is not the pinned one.
#[cfg(unix)]
pub async fn run(_qualified: &Qualified, l: Launch) -> Result<Receipt, HarnessError> {
    use std::os::unix::process::ExitStatusExt;
    if l.prompt.len() > MAX_PROMPT || l.prompt.is_empty() {
        return Err(HarnessError::Refused("prompt must be 1..64 KiB".into()));
    }
    let actual = file_digest(&l.binary)?;
    if actual != l.expected_sha256 {
        return Err(HarnessError::Drifted {
            expected: l.expected_sha256,
            actual,
        });
    }
    let before = workspace_digest(&l.workspace);
    let home = tempfile::Builder::new()
        .prefix("aicos-harness-")
        .tempdir()?;
    let home_path = home.path().to_path_buf();
    std::fs::write(home_path.join("config.toml"), &l.config_toml)?;
    let started = Instant::now();
    let mut child = Command::new(&l.binary)
        .args([
            "exec",
            "--json",
            "--skip-git-repo-check",
            "--sandbox",
            "read-only",
            "--cd",
        ])
        .arg(&l.workspace)
        .arg("-")
        .env_clear()
        .env("HOME", &home_path)
        .env("CODEX_HOME", &home_path)
        .env("PATH", "/usr/bin:/bin")
        .env(BROKER_TOKEN_ENV, &l.broker_token)
        .current_dir(&l.workspace)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .process_group(0)
        .kill_on_drop(true)
        .spawn()?;
    let pgid = child.id().map(|p| p as i32).unwrap_or(0);
    if let Some(mut stdin) = child.stdin.take() {
        // A harness that exits before reading its prompt is judged by its output and exit.
        let _ = stdin.write_all(l.prompt.as_bytes()).await;
        let _ = stdin.shutdown().await;
    }
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| HarnessError::Io("no stdout".into()))?;
    let mut reader = BufReader::new(stdout);
    let deadline = tokio::time::Instant::now() + l.timeout;
    let mut stop: Option<&'static str> = None;
    let mut total = 0usize;
    let mut seen: HashSet<String> = HashSet::new();
    let mut operations: Vec<Value> = Vec::new();
    let mut usage: Option<(u64, Option<u64>, u64)> = Some((0, None, 0));
    let mut completed_turns = 0u32;
    let mut failed = false;
    let mut final_message = None;
    let mut line = Vec::new();
    // Once the harness process itself exits, a background child it left behind may still hold
    // stdout open; read what remains for a short grace period instead of waiting for EOF until
    // the run deadline (which would misreport a finished harness as timed out).
    let mut exited_grace: Option<tokio::time::Instant> = None;
    let mut keep_partial = false;
    loop {
        if !keep_partial {
            line.clear();
        }
        keep_partial = false;
        let mut limited = (&mut reader).take((MAX_LINE + 1 - line.len().min(MAX_LINE)) as u64);
        let read = tokio::select! {
            r = limited.read_until(b'\n', &mut line) => r,
            w = child.wait(), if exited_grace.is_none() => {
                w?;
                exited_grace = Some(tokio::time::Instant::now() + Duration::from_millis(500));
                keep_partial = true;
                continue;
            }
            () = tokio::time::sleep_until(exited_grace.unwrap_or(deadline)) => {
                if exited_grace.is_none() {
                    stop = Some("timeout");
                }
                break;
            }
            () = l.cancel.cancelled() => { stop = Some("stopRequested"); break; }
        };
        let n = read?;
        if n == 0 {
            break;
        }
        total += n;
        if total > l.max_output_bytes || (n > MAX_LINE && !line.ends_with(b"\n")) {
            stop = Some("outputLimit");
            break;
        }
        let text = String::from_utf8_lossy(&line);
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        match classify(text) {
            Event::Malformed => {
                stop = Some("malformedOutput");
                break;
            }
            Event::TurnCompleted { usage: u } => {
                completed_turns += 1;
                usage = match (usage, u) {
                    (Some((ai, ac, ao)), Some((i, c, o))) => Some((
                        ai.saturating_add(i),
                        match (ac, c) {
                            (Some(a), Some(b)) => Some(a.saturating_add(b)),
                            (a, b) => a.or(b),
                        },
                        ao.saturating_add(o),
                    )),
                    _ => None,
                };
            }
            Event::TurnFailed | Event::Error => failed = true,
            Event::Operation {
                id,
                kind,
                server,
                tool,
                message,
            } => {
                if let Some(m) = message {
                    final_message = Some(m);
                }
                let key = id.unwrap_or_else(|| format!("#{}", operations.len()));
                if seen.insert(key) {
                    let ok =
                        permitted(kind, server.as_deref(), tool.as_deref(), &l.permitted_tools);
                    if operations.len() < MAX_OPERATIONS {
                        operations.push(json!({"kind":kind,"server":server,"tool":tool,
                            "permitted":ok}));
                    }
                    if !ok {
                        stop = Some("deniedTool");
                        break;
                    }
                }
            }
            Event::ThreadStarted | Event::Other => {}
        }
    }
    if stop.is_some() && pgid > 0 {
        kill_group(pgid);
    }
    let status = match tokio::time::timeout(Duration::from_secs(5), child.wait()).await {
        Ok(s) => Some(s?),
        Err(_) => {
            kill_group(pgid);
            child.wait().await.ok()
        }
    };
    // Anything the harness left running in its group (background children) is stray.
    let stray = pgid > 0 && group_alive(pgid);
    let terminated = pgid <= 0 || end_group(pgid).await;
    let duration_ms = started.elapsed().as_millis() as u64;
    let exit_code = status.and_then(|s| s.code());
    let signal = status.and_then(|s| s.signal());
    drop(reader);
    let home_removed = home.close().is_ok() && !home_path.exists();
    let after = workspace_digest(&l.workspace);
    let workspace_unchanged = match (before, after) {
        (Some(b), Some(a)) => Some(a == b),
        _ => None,
    };
    let stop_reason = match stop {
        Some(s) => s,
        None if workspace_unchanged == Some(false) => "workspaceModified",
        None if failed || exit_code != Some(0) || completed_turns == 0 => "failed",
        None => "completed",
    };
    if completed_turns == 0 {
        usage = None;
    }
    Ok(Receipt {
        stop_reason,
        exit_code,
        signal,
        duration_ms,
        process_tree_terminated: terminated,
        operations,
        usage,
        home_removed,
        workspace_unchanged,
        stray_processes_remained: stray,
        final_message,
    })
}

#[cfg(test)]
#[path = "harness_tests.rs"]
mod tests;
