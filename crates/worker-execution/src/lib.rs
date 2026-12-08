//! Execution shared by the hosted and private workers. Private jobs are validated before
//! resolving credentials or accessing a working copy.
pub mod acp;
pub mod actions;
mod contract;
pub mod file_duplicates;
pub mod git_index;
pub mod filesystem;
pub mod folder_batches;
pub mod folder_intake;
pub mod folder_roots;
pub mod harness;
pub mod model;
pub mod pages;
pub mod publication;
pub mod publish;
pub mod repository;
pub mod reviewed_ops;
pub mod search;
pub mod state;
pub mod worktree;
use serde_json::{Value, json};
use std::{
    fmt,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio_util::sync::CancellationToken;

#[derive(Debug)]
pub struct JobError {
    pub kind: &'static str,
    pub message: String,
    pub retryable: bool,
}
impl JobError {
    pub fn new(kind: &'static str, msg: impl Into<String>) -> Self {
        Self {
            kind,
            message: msg.into(),
            retryable: false,
        }
    }
    pub fn invalid(msg: impl Into<String>) -> Self {
        Self::new("PoolInputInvalid", msg)
    }
    pub fn provider(msg: impl Into<String>, retryable: bool) -> Self {
        Self {
            kind: "ProviderError",
            message: msg.into(),
            retryable,
        }
    }
}
impl fmt::Display for JobError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for JobError {}
impl From<std::io::Error> for JobError {
    fn from(e: std::io::Error) -> Self {
        Self {
            kind: "PoolJobFailed",
            message: e.to_string(),
            retryable: true,
        }
    }
}

#[derive(Clone, Default)]
pub struct Mutations(Arc<Mutex<Vec<Value>>>);
impl Mutations {
    pub fn sent(&self, method: &str) -> usize {
        let mut log = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let index = log.len();
        if index < 20 {
            log.push(json!({"method":method,"acknowledged":false}));
        }
        index
    }
    pub fn acknowledge(&self, i: usize) {
        if let Some(v) = self.0.lock().unwrap_or_else(|e| e.into_inner()).get_mut(i) {
            v["acknowledged"] = true.into();
        }
    }
    pub fn snapshot(&self) -> Vec<Value> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

#[derive(Clone)]
pub struct Executor {
    pub http: reqwest::Client,
    pub tenant: String,
    pub ollama_url: reqwest::Url,
    pub allow_loopback: bool,
    pub scripted: Option<String>,
    pub output_cap: Option<u64>,
    pub runners: Vec<String>,
    pub workspace_root: PathBuf,
    /// ADR-0204: the runtime components retired by the operator, as last distributed to this
    /// process (the private worker refreshes it with each heartbeat).
    pub retirements: Arc<Mutex<Vec<aicos_sandbox::runtime::Retirement>>>,
}

impl Executor {
    pub fn retired(&self) -> Vec<aicos_sandbox::runtime::Retirement> {
        self.retirements
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
    pub async fn execute(
        &self,
        kind: &str,
        input: Value,
        cancel: &CancellationToken,
        mutations: &Mutations,
    ) -> Result<Value, JobError> {
        contract::check(kind, &input)?;
        let tenant = input
            .get("tenantId")
            .or_else(|| input.pointer("/repo/tenantId"))
            .and_then(Value::as_str);
        if tenant != Some(self.tenant.as_str()) {
            return Err(JobError::new(
                "PoolTenantMismatch",
                "this private worker pool serves another organization",
            ));
        }
        match kind {
            "model_step" | "plan_step" => model::pool_call(self, &input, cancel).await,
            _ => worktree::execute(self, kind, &input, cancel, mutations).await,
        }
    }
}

pub fn http_client() -> anyhow::Result<reqwest::Client> {
    let trust = aicos_outbound::tls::Trust::standalone()?;
    let mut b = reqwest::Client::builder()
        .use_preconfigured_tls(trust.builder().build()?)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .referer(false)
        .connect_timeout(std::time::Duration::from_secs(10))
        .no_proxy();
    if aicos_outbound::tls::env_proxy_enabled() {
        let env = |low, high| {
            std::env::var(low)
                .ok()
                .or_else(|| std::env::var(high).ok())
                .filter(|s| !s.is_empty())
        };
        let http = env("http_proxy", "HTTP_PROXY");
        let https = env("https_proxy", "HTTPS_PROXY").or_else(|| http.clone());
        let bypass = env("no_proxy", "NO_PROXY").and_then(|v| reqwest::NoProxy::from_string(&v));
        for proxy in [
            http.map(reqwest::Proxy::http),
            https.map(reqwest::Proxy::https),
        ]
        .into_iter()
        .flatten()
        {
            b = b.proxy(proxy?.no_proxy(bypass.clone()));
        }
    }
    Ok(b.build()?)
}

pub fn resolve_env(reference: &str, tenant: &str) -> Result<String, JobError> {
    let err = |m: String| JobError::new("SecretUnavailable", m);
    let name = reference.strip_prefix("env:").ok_or_else(|| {
        err(if reference.starts_with("vault:") {
            format!(
                "{reference} is a secret store reference, which is not available to this process"
            )
        } else {
            "unsupported secret reference".into()
        })
    })?;
    let permitted = name.starts_with(&format!(
        "T_{}_",
        tenant.replace('-', "").to_ascii_uppercase()
    )) || std::env::var("SHARED_SECRET_REFS")
        .unwrap_or_default()
        .split(',')
        .any(|s| s.trim() == reference);
    if !(3..=64).contains(&name.len())
        || !name.as_bytes()[0].is_ascii_uppercase()
        || !name
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
        || !permitted
    {
        return Err(err(
            "this secret reference is not permitted for the organization".into(),
        ));
    }
    std::env::var(name)
        .ok()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| err(format!("secret {name} is not available to this process")))
}
