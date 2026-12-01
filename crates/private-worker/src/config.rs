use anyhow::{Context, Result, ensure};
use reqwest::Url;
use std::{env, path::PathBuf, time::Duration};

pub const VERSION: &str = "aicos-private-worker/1.5.0";
pub struct Config {
    pub token: String,
    pub log: String,
    pub api: Url,
    pub concurrency: usize,
    pub ollama: Url,
    pub port: u16,
    pub heartbeat: Duration,
    pub loopback: bool,
    pub scripted: Option<String>,
    pub runners: Vec<String>,
    pub output_cap: Option<u64>,
    pub state: PathBuf,
    /// ADR-0195: where this installation keeps its key and id; `None` (PRIVATE_POOL_IDENTITY=
    /// shared) keeps authenticating every call with the shared pool token.
    pub identity: Option<PathBuf>,
}
fn value(key: &str, default: &str) -> String {
    env::var(key).unwrap_or_else(|_| default.into())
}
fn integer(key: &str, default: u64, min: u64, max: u64) -> Result<u64> {
    let raw = value(key, &default.to_string());
    let n = raw
        .trim()
        .parse::<u64>()
        .with_context(|| format!("{key} must be an integer"))?;
    ensure!(
        (min..=max).contains(&n),
        "{key} must be between {min} and {max}"
    );
    Ok(n)
}
/// One identity per control plane, pool token and state directory: two installations on one host
/// with their own state directories never share a key.
fn default_identity(state: &std::path::Path, api: &Url, token: &str) -> PathBuf {
    let scope = ring::digest::digest(
        &ring::digest::SHA256,
        format!("{}\n{token}", api.origin().ascii_serialization()).as_bytes(),
    );
    let name: String = scope.as_ref()[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    state.join(format!("installation-{name}.json"))
}

#[cfg(test)]
#[test]
fn sibling_state_directories_get_their_own_identity() {
    let api: Url = "http://127.0.0.1:4000".parse().unwrap();
    let a = default_identity(std::path::Path::new("/srv/w/a"), &api, "aicos_pool_x");
    let b = default_identity(std::path::Path::new("/srv/w/b"), &api, "aicos_pool_x");
    assert_ne!(a, b);
    assert!(a.starts_with("/srv/w/a"));
}

impl Config {
    pub fn load() -> Result<Self> {
        for key in [
            "WORKER_DATABASE_URL",
            "DATABASE_URL",
            "DATABASE_OWNER_URL",
            "WORKER_ENVELOPE_KEY",
        ] {
            ensure!(
                env::var(key).unwrap_or_default().is_empty(),
                "{key} must not be set (a private worker never receives database credentials or the envelope key)"
            );
        }
        let token = env::var("PRIVATE_POOL_TOKEN").context("PRIVATE_POOL_TOKEN is required")?;
        ensure!(
            token
                .strip_prefix("aicos_pool_")
                .is_some_and(|s| s.len() == 43
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))),
            "PRIVATE_POOL_TOKEN must be an aicos_pool_ token"
        );
        let api = Url::parse(&env::var("AICOS_API_URL").context("AICOS_API_URL is required")?)?;
        let node_env = value("NODE_ENV", "production");
        ensure!(
            matches!(node_env.as_str(), "production" | "development" | "test"),
            "invalid NODE_ENV"
        );
        let loopback = api.host_str().is_some_and(|host| {
            host.eq_ignore_ascii_case("localhost")
                || host
                    .trim_matches(&['[', ']'][..])
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())
        });
        ensure!(
            api.scheme() == "https"
                || api.scheme() == "http" && (loopback || node_env != "production"),
            "AICOS_API_URL must be https (plain http only for a loopback host)"
        );
        let scripted = env::var("AICOS_PRIVATE_POOL_TEST_MODEL").ok();
        ensure!(
            scripted.is_none() || node_env == "test",
            "AICOS_PRIVATE_POOL_TEST_MODEL is test-only and accepted only when NODE_ENV=test"
        );
        let scripted = scripted
            .map(|s| {
                s.strip_prefix("scripted:")
                    .filter(|s| (1..=500).contains(&s.encode_utf16().count()))
                    .map(str::to_owned)
                    .context("invalid scripted model")
            })
            .transpose()?;
        let runners: Vec<_> = value("PRIVATE_POOL_TEST_RUNNERS", "node_test")
            .split(',')
            .map(|s| s.trim().to_owned())
            .collect();
        ensure!(
            runners
                .iter()
                .all(|s| matches!(s.as_str(), "node_test" | "python_unittest")),
            "invalid PRIVATE_POOL_TEST_RUNNERS"
        );
        let allow = value("ALLOW_LOOPBACK_MODEL_ENDPOINTS", "true");
        ensure!(
            matches!(allow.as_str(), "true" | "false"),
            "invalid ALLOW_LOOPBACK_MODEL_ENDPOINTS"
        );
        let log = value("LOG_LEVEL", "info");
        ensure!(
            matches!(
                log.as_str(),
                "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent"
            ),
            "invalid LOG_LEVEL"
        );
        let state = env::var_os("PRIVATE_POOL_STATE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(value("HOME", ".")).join(".aicos-private-worker/stop-reports")
            });
        ensure!(
            !state.as_os_str().is_empty(),
            "PRIVATE_POOL_STATE_DIR must not be empty"
        );
        let identity = match value("PRIVATE_POOL_IDENTITY", "installation").as_str() {
            "shared" => None,
            "installation" => Some(match env::var_os("PRIVATE_POOL_INSTALLATION_FILE") {
                Some(path) if !path.is_empty() => PathBuf::from(path),
                Some(_) => anyhow::bail!("PRIVATE_POOL_INSTALLATION_FILE must not be empty"),
                None => default_identity(&state, &api, &token),
            }),
            _ => anyhow::bail!("PRIVATE_POOL_IDENTITY must be installation or shared"),
        };
        Ok(Self {
            identity,
            token,
            log,
            api,
            concurrency: integer("POOL_CONCURRENCY", 4, 1, 16)? as usize,
            ollama: Url::parse(&value("OLLAMA_URL", "http://127.0.0.1:11434"))?,
            port: integer("WORKER_HEALTH_PORT", 4003, 1, 65535)? as u16,
            heartbeat: Duration::from_secs(integer("HEARTBEAT_INTERVAL_SECONDS", 30, 5, 60)?),
            loopback: allow == "true",
            scripted,
            runners,
            output_cap: env::var("PRIVATE_POOL_MAX_OUTPUT_TOKENS")
                .ok()
                .map(|_| integer("PRIVATE_POOL_MAX_OUTPUT_TOKENS", 4096, 1, 4096))
                .transpose()?,
            state,
        })
    }
}
