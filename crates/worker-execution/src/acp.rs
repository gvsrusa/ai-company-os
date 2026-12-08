//! ADR-0236 (Cowork 12b): the handshake of a custom ACP (Agent Client Protocol v1) agent over
//! stdio, and the resolution of its registered executable on the installation.
//!
//! [`resolve_executable`] is metadata only: it reports whether the registered path is an
//! executable regular file and its SHA-256, and never runs it. [`handshake`] is execution: it
//! starts the pinned binary with the registered argument vector, a cleared environment plus the
//! resolved credential references, in its own process group, sends `initialize` and
//! `session/new`, classifies the answer (handshaken with the negotiated protocol, capabilities,
//! authentication methods and advertised modes; authentication required; incompatible; offline;
//! malformed; timed out; stopped) and always ends the whole process tree. A handshake proves the
//! peer speaks the protocol, never that a task in any mode passed.
//!
//! **Live handshakes are disabled.** [`handshake`] requires a [`Qualified`] value, obtainable only
//! from [`crate::harness::live_gate`] with every queue 2a/2b proof present, and this build has
//! none. The tests drive the mechanics with local stand-in agents (`/bin/sh` scripts), never a
//! real agent CLI; a stand-in proves the client's classification and containment, never a tuple.
#![allow(clippy::result_large_err)] // ponytail: Outcome-carrying errors are built once per handshake; boxing buys nothing.
use crate::harness::{HarnessError, Qualified, file_digest};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
};
use tokio_util::sync::CancellationToken;

pub const ADAPTER: &str = "acp_stdio";
pub const ADAPTER_VERSION: &str = "1.0.0";
pub const PROTOCOL_VERSION: &str = "acp/1";
/// The ACP wire protocol version this client speaks.
pub const WIRE_VERSION: u64 = 1;
pub const TRANSPORT: &str = "stdio";
/// ACP's "authentication required" JSON-RPC error.
pub const AUTH_REQUIRED: i64 = -32000;

const MAX_LINE: usize = 64 * 1024;
const MAX_LINES: usize = 256;
const MAX_MODES: usize = 16;
const MAX_AUTH_METHODS: usize = 8;

/// What the installation found at a registered executable path (never its content or output).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Resolution {
    Resolved { sha256: String },
    Missing,
    NotExecutable,
    Failed,
}
impl Resolution {
    /// `AcpResolutionStatus` in `packages/contracts/src/acp-registration.ts`.
    pub fn status(&self) -> &'static str {
        match self {
            Self::Resolved { .. } => "resolved",
            Self::Missing => "missing",
            Self::NotExecutable => "notExecutable",
            Self::Failed => "failed",
        }
    }
}

/// Resolves a registered absolute path: a regular file with an execute bit, and its digest.
#[cfg(unix)]
pub fn resolve_executable(path: &Path) -> Resolution {
    use std::os::unix::fs::PermissionsExt;
    if !path.is_absolute() {
        return Resolution::Failed;
    }
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Resolution::Missing,
        Err(_) => return Resolution::Failed,
    };
    if !meta.is_file() || meta.permissions().mode() & 0o111 == 0 {
        return Resolution::NotExecutable;
    }
    match file_digest(path) {
        Ok(sha256) => Resolution::Resolved { sha256 },
        Err(_) => Resolution::Failed,
    }
}

/// One handshake of the pinned binary.
pub struct Handshake {
    pub binary: PathBuf,
    pub expected_sha256: String,
    pub arguments: Vec<String>,
    /// The resolved credential references (`env` name, value); nothing else is inherited.
    pub env: Vec<(String, String)>,
    /// The empty per-handshake directory the agent is started in and `session/new` names.
    pub cwd: PathBuf,
    pub timeout: Duration,
    pub cancel: CancellationToken,
}

/// The negotiated facts of a successful handshake (bounded; no free text beyond names).
#[derive(Clone, Debug, PartialEq)]
pub struct Facts {
    pub protocol_version: u64,
    pub agent_name: Option<String>,
    pub agent_version: Option<String>,
    /// The agent's capabilities, reduced to the known boolean flags.
    pub capabilities: Value,
    pub auth_methods: Vec<String>,
    /// `(id, name)` of each advertised mode.
    pub modes: Vec<(String, String)>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    Handshaken(Facts),
    /// The binary is gone (or cannot be started) at launch.
    MissingExecutable,
    AuthenticationRequired {
        methods: Vec<String>,
    },
    Incompatible {
        reason: String,
    },
    /// The peer exited or closed its output before answering.
    Offline,
    MalformedOutput,
    TimedOut,
    Stopped,
}
impl Outcome {
    /// `AcpHandshakeOutcome` in the contracts.
    pub fn name(&self) -> &'static str {
        match self {
            Self::Handshaken(_) => "handshaken",
            Self::MissingExecutable => "missingExecutable",
            Self::AuthenticationRequired { .. } => "authenticationRequired",
            Self::Incompatible { .. } => "incompatible",
            Self::Offline => "offline",
            Self::MalformedOutput => "malformedOutput",
            Self::TimedOut => "timedOut",
            Self::Stopped => "stopped",
        }
    }
}

#[derive(Debug)]
pub struct Receipt {
    pub outcome: Outcome,
    pub duration_ms: u64,
    /// No process of the agent's group remained after the handshake.
    pub process_tree_terminated: bool,
}
impl Receipt {
    pub fn exit_json(&self) -> Value {
        json!({"outcome": self.outcome.name(), "durationMs": self.duration_ms,
            "processTreeTerminated": self.process_tree_terminated})
    }
}

fn bounded(v: Option<&Value>, max: usize) -> Option<String> {
    v.and_then(Value::as_str)
        .map(|s| s.chars().filter(|c| !c.is_control()).take(max).collect())
}

/// The known capability flags, as booleans (presence of an object counts as supported).
fn capabilities(v: Option<&Value>) -> Value {
    let flag = |path: &[&str]| {
        let mut cur = v;
        for p in path {
            cur = cur.and_then(|c| c.get(*p));
        }
        match cur {
            Some(Value::Bool(b)) => *b,
            Some(Value::Object(_)) => true,
            _ => false,
        }
    };
    json!({
        "loadSession": flag(&["loadSession"]),
        "promptImage": flag(&["promptCapabilities", "image"]),
        "promptAudio": flag(&["promptCapabilities", "audio"]),
        "promptEmbeddedContext": flag(&["promptCapabilities", "embeddedContext"]),
        "mcpHttp": flag(&["mcpCapabilities", "http"]),
        "mcpSse": flag(&["mcpCapabilities", "sse"]),
    })
}

/// Classifies the `initialize` response. `Ok` carries the partial facts (no modes yet).
pub fn classify_initialize(v: &Value) -> Result<Facts, Outcome> {
    if let Some(err) = v.get("error") {
        let code = err.get("code").and_then(Value::as_i64).unwrap_or(0);
        if code == AUTH_REQUIRED {
            return Err(Outcome::AuthenticationRequired { methods: vec![] });
        }
        return Err(Outcome::Incompatible {
            reason: format!("initialize was refused with error {code}"),
        });
    }
    let Some(r) = v.get("result").filter(|r| r.is_object()) else {
        return Err(Outcome::MalformedOutput);
    };
    let Some(version) = r.get("protocolVersion").and_then(Value::as_u64) else {
        return Err(Outcome::MalformedOutput);
    };
    if version != WIRE_VERSION {
        return Err(Outcome::Incompatible {
            reason: format!("the agent speaks ACP {version}; this client speaks {WIRE_VERSION}"),
        });
    }
    let auth_methods = r
        .get("authMethods")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|m| bounded(m.get("id"), 64))
                .take(MAX_AUTH_METHODS)
                .collect()
        })
        .unwrap_or_default();
    let info = r.get("agentInfo");
    Ok(Facts {
        protocol_version: version,
        agent_name: bounded(info.and_then(|i| i.get("name")), 100),
        agent_version: bounded(info.and_then(|i| i.get("version")), 64),
        capabilities: capabilities(r.get("agentCapabilities")),
        auth_methods,
        modes: vec![],
    })
}

/// Classifies the `session/new` response into the advertised modes, or the refusal.
pub fn classify_session(v: &Value, facts: &Facts) -> Result<Vec<(String, String)>, Outcome> {
    if let Some(err) = v.get("error") {
        let code = err.get("code").and_then(Value::as_i64).unwrap_or(0);
        if code == AUTH_REQUIRED {
            return Err(Outcome::AuthenticationRequired {
                methods: facts.auth_methods.clone(),
            });
        }
        return Err(Outcome::Incompatible {
            reason: format!("session/new was refused with error {code}"),
        });
    }
    let Some(r) = v.get("result").filter(|r| r.is_object()) else {
        return Err(Outcome::MalformedOutput);
    };
    if r.get("sessionId").and_then(Value::as_str).is_none() {
        return Err(Outcome::MalformedOutput);
    }
    let valid_id = |s: &str| {
        (1..=64).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    };
    let mut modes: Vec<(String, String)> = Vec::new();
    let mut push = |id: Option<&Value>, name: Option<&Value>| {
        if let Some(id) = id.and_then(Value::as_str).filter(|s| valid_id(s))
            && modes.len() < MAX_MODES
            && !modes.iter().any(|(m, _)| m == id)
        {
            let name = bounded(name, 100).filter(|n| !n.is_empty());
            modes.push((id.to_owned(), name.unwrap_or_else(|| id.to_owned())));
        }
    };
    // Stable v1: `modes.availableModes`; or a `configOptions` select of category `mode`.
    if let Some(list) = r
        .get("modes")
        .and_then(|m| m.get("availableModes"))
        .and_then(Value::as_array)
    {
        for m in list {
            push(m.get("id"), m.get("name"));
        }
    }
    if let Some(opts) = r.get("configOptions").and_then(Value::as_array) {
        for o in opts
            .iter()
            .filter(|o| o.get("category").and_then(Value::as_str) == Some("mode"))
        {
            for m in o
                .get("options")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                push(m.get("value"), m.get("name"));
            }
        }
    }
    Ok(modes)
}

/// Reads JSON-RPC lines until the response with `id`, skipping notifications and requests.
async fn response<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    id: u64,
) -> Result<Value, Outcome> {
    for _ in 0..MAX_LINES {
        let mut buf = Vec::new();
        let n = (&mut *reader)
            .take(MAX_LINE as u64 + 1)
            .read_until(b'\n', &mut buf)
            .await
            .map_err(|_| Outcome::Offline)?;
        if n == 0 {
            return Err(Outcome::Offline);
        }
        if buf.len() > MAX_LINE {
            return Err(Outcome::MalformedOutput);
        }
        let line = String::from_utf8(buf).map_err(|_| Outcome::MalformedOutput)?;
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let v: Value = serde_json::from_str(line).map_err(|_| Outcome::MalformedOutput)?;
        if v.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return Err(Outcome::MalformedOutput);
        }
        if v.get("method").is_some() {
            continue;
        }
        if v.get("id").and_then(Value::as_u64) == Some(id) {
            return Ok(v);
        }
    }
    Err(Outcome::MalformedOutput)
}

/// The exchange after launch: `initialize`, then `session/new` in the per-handshake directory.
async fn exchange<W, R>(stdin: &mut W, reader: &mut R, cwd: &Path) -> Outcome
where
    W: tokio::io::AsyncWrite + Unpin,
    R: tokio::io::AsyncBufRead + Unpin,
{
    let init = json!({"jsonrpc":"2.0","id":0,"method":"initialize","params":{
        "protocolVersion": WIRE_VERSION,
        "clientCapabilities": {"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},
        "clientInfo": {"name":"aicos","version":ADAPTER_VERSION}}});
    if stdin
        .write_all(format!("{init}\n").as_bytes())
        .await
        .is_err()
    {
        return Outcome::Offline;
    }
    let facts = match response(reader, 0).await.map(|v| classify_initialize(&v)) {
        Ok(Ok(f)) => f,
        Ok(Err(o)) | Err(o) => return o,
    };
    let session = json!({"jsonrpc":"2.0","id":1,"method":"session/new","params":{
        "cwd": cwd.to_string_lossy(), "mcpServers": []}});
    if stdin
        .write_all(format!("{session}\n").as_bytes())
        .await
        .is_err()
    {
        return Outcome::Offline;
    }
    match response(reader, 1)
        .await
        .map(|v| classify_session(&v, &facts))
    {
        Ok(Ok(modes)) => Outcome::Handshaken(Facts { modes, ..facts }),
        Ok(Err(o)) | Err(o) => o,
    }
}

/// Runs one handshake. Refuses before starting anything when the executable is not the pinned
/// one (`Drifted`), and reports `MissingExecutable` when it is gone.
#[cfg(unix)]
pub async fn handshake(_qualified: &Qualified, h: Handshake) -> Result<Receipt, HarnessError> {
    let started = Instant::now();
    let done = |outcome: Outcome, terminated: bool| Receipt {
        outcome,
        duration_ms: started.elapsed().as_millis() as u64,
        process_tree_terminated: terminated,
    };
    match resolve_executable(&h.binary) {
        Resolution::Resolved { sha256 } if sha256 == h.expected_sha256 => {}
        Resolution::Resolved { sha256 } => {
            return Err(HarnessError::Drifted {
                expected: h.expected_sha256,
                actual: sha256,
            });
        }
        _ => return Ok(done(Outcome::MissingExecutable, true)),
    }
    let mut cmd = Command::new(&h.binary);
    cmd.args(&h.arguments)
        .env_clear()
        .env("HOME", &h.cwd)
        .env("PATH", "/usr/bin:/bin");
    for (k, v) in &h.env {
        cmd.env(k, v);
    }
    let spawned = cmd
        .current_dir(&h.cwd)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .process_group(0)
        .kill_on_drop(true)
        .spawn();
    let mut child = match spawned {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(done(Outcome::MissingExecutable, true));
        }
        Err(e) => return Err(e.into()),
    };
    let pgid = child.id().map(|p| p as i32).unwrap_or(0);
    let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        crate::harness::end_group(pgid).await;
        return Err(HarnessError::Io("no stdio".into()));
    };
    let mut reader = BufReader::new(stdout);
    let outcome = tokio::select! {
        o = exchange(&mut stdin, &mut reader, &h.cwd) => o,
        () = tokio::time::sleep(h.timeout) => Outcome::TimedOut,
        () = h.cancel.cancelled() => Outcome::Stopped,
    };
    drop(stdin);
    let terminated = if pgid > 0 {
        crate::harness::end_group(pgid).await
    } else {
        true
    };
    let _ = child.wait().await;
    Ok(done(outcome, terminated))
}

#[cfg(test)]
#[path = "acp_tests.rs"]
mod tests;
