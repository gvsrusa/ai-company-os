//! ADR-0204: what executes a sandboxed job, as the container engine itself reports it, and the
//! refusal, before any container is created, of a retired component or of a configured OCI
//! runtime the engine does not offer.
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;
use tokio::time::timeout;

/// Component kinds recorded per executed job and accepted in a retirement.
pub const KINDS: [&str; 6] = [
    "sandbox_image",
    "test_runner",
    "container_engine",
    "container_runtime",
    "host_kernel",
    "browser",
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Component {
    pub kind: String,
    pub version: String,
}

/// A component an operator retired, as distributed to workers.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Retirement {
    pub kind: String,
    pub version: String,
    pub reason: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// The configured OCI runtime is not offered by the container engine.
    Unavailable {
        runtime: String,
        offered: Vec<String>,
    },
    /// A component of this job is retired.
    Retired(Retirement),
}

impl Refusal {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Unavailable { .. } => "runtime_unavailable",
            Self::Retired(_) => "runtime_retired",
        }
    }
    pub fn message(&self) -> String {
        match self {
            Self::Unavailable { runtime, offered } => format!(
                "runtime_unavailable: the container engine does not offer the required sandbox runtime {runtime} (it offers {}); no container was started",
                if offered.is_empty() {
                    "none".into()
                } else {
                    offered.join(", ")
                }
            ),
            Self::Retired(r) => format!(
                "runtime_retired: {} {} is retired ({}); no container was started",
                r.kind, r.version, r.reason
            ),
        }
    }
}

/// An OCI runtime name as `docker run --runtime` takes it.
pub fn valid_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}

fn bounded(s: &str) -> String {
    let clean: String = s
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(300)
        .collect();
    if clean.is_empty() {
        "unknown".into()
    } else {
        clean
    }
}

/// The container engine's own description of itself (`docker info`).
pub async fn engine() -> Result<Value> {
    let output = timeout(
        Duration::from_secs(10),
        crate::docker()
            .args(["info", "--format", "{{json .}}"])
            .output(),
    )
    .await
    .context("the container engine did not describe itself in time")??;
    ensure!(
        output.status.success(),
        "the container engine is unavailable: {}",
        String::from_utf8_lossy(&output.stderr)
            .chars()
            .take(200)
            .collect::<String>()
    );
    Ok(serde_json::from_slice(&output.stdout)?)
}

/// The version a runtime reports in its OCI features, when it does (runc does).
fn runtime_version(info: &Value, name: &str) -> String {
    let features = info["Runtimes"][name]["status"]["org.opencontainers.runtime-spec.features"]
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let version = features.as_ref().and_then(|f| {
        f["annotations"]
            .as_object()?
            .iter()
            .find(|(k, _)| k.starts_with("org.opencontainers.") && k.ends_with(".version"))
            .and_then(|(_, v)| v.as_str())
            .map(str::trim)
            .filter(|v| !v.is_empty())
    });
    match version {
        Some(v) => bounded(&format!("{name}@{v}")),
        None => bounded(name),
    }
}

/// The components a job with this image and runner would execute on, or the refusal when the
/// configured runtime is not offered.
pub fn components(
    info: &Value,
    image: &str,
    runner: &str,
    runtime: Option<&str>,
) -> Result<Vec<Component>, Refusal> {
    let offered: Vec<String> = info["Runtimes"]
        .as_object()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    let name = match runtime {
        Some(r) if !offered.iter().any(|o| o == r) => {
            return Err(Refusal::Unavailable {
                runtime: r.into(),
                offered,
            });
        }
        Some(r) => r.to_owned(),
        None => info["DefaultRuntime"]
            .as_str()
            .unwrap_or("unknown")
            .to_owned(),
    };
    let tag = image
        .split_once('@')
        .map(|(t, _)| t)
        .unwrap_or(image)
        .rsplit_once(':')
        .map(|(_, t)| t)
        .unwrap_or("unknown");
    let c = |kind: &str, version: String| Component {
        kind: kind.into(),
        version: bounded(&version),
    };
    Ok(vec![
        c("sandbox_image", image.into()),
        c("test_runner", format!("{runner}@{tag}")),
        c(
            "container_engine",
            info["ServerVersion"].as_str().unwrap_or("").into(),
        ),
        c("container_runtime", runtime_version(info, &name)),
        c(
            "host_kernel",
            info["KernelVersion"].as_str().unwrap_or("").into(),
        ),
    ])
}

/// The first retirement in force for one of these components.
pub fn retired<'a>(components: &[Component], retired: &'a [Retirement]) -> Option<&'a Retirement> {
    retired.iter().find(|r| {
        components
            .iter()
            .any(|c| c.kind == r.kind && c.version == r.version)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn info() -> Value {
        let features =
            json!({"annotations":{"org.opencontainers.runc.version":"1.3.5\n"}}).to_string();
        json!({
            "ServerVersion": "29.4.1",
            "KernelVersion": "6.12.76-linuxkit",
            "DefaultRuntime": "runc",
            "Runtimes": {
                "runc": {"path":"runc","status":{"org.opencontainers.runtime-spec.features": features}},
                "io.containerd.runc.v2": {"path":"runc"}
            }
        })
    }
    const IMAGE: &str = "node:22-trixie-slim@sha256:68c76cfad89921b927eae28ba21407475e29d0ce450afcdbe70c1532db042b64";

    #[test]
    fn records_what_the_engine_reports() {
        let got = components(&info(), IMAGE, "node_test", None).unwrap();
        let pairs: Vec<(&str, &str)> = got
            .iter()
            .map(|c| (c.kind.as_str(), c.version.as_str()))
            .collect();
        assert_eq!(
            pairs,
            [
                ("sandbox_image", IMAGE),
                ("test_runner", "node_test@22-trixie-slim"),
                ("container_engine", "29.4.1"),
                ("container_runtime", "runc@1.3.5"),
                ("host_kernel", "6.12.76-linuxkit"),
            ]
        );
        let other = components(&info(), IMAGE, "node_test", Some("io.containerd.runc.v2")).unwrap();
        assert_eq!(other[3].version, "io.containerd.runc.v2");
    }

    #[test]
    fn refuses_a_runtime_the_engine_does_not_offer() {
        let e = components(&info(), IMAGE, "node_test", Some("runsc")).unwrap_err();
        assert_eq!(e.code(), "runtime_unavailable");
        assert!(e.message().contains("runsc"));
        assert!(e.message().contains("no container was started"));
        assert!(valid_name("runsc") && !valid_name("runsc;rm") && !valid_name(""));
    }

    #[test]
    fn finds_a_retired_component() {
        let got = components(&info(), IMAGE, "node_test", None).unwrap();
        let none = [Retirement {
            kind: "host_kernel".into(),
            version: "5.0.0".into(),
            reason: "old".into(),
        }];
        assert!(retired(&got, &none).is_none());
        let some = [Retirement {
            kind: "container_runtime".into(),
            version: "runc@1.3.5".into(),
            reason: "CVE".into(),
        }];
        let hit = retired(&got, &some).unwrap();
        assert_eq!(
            Refusal::Retired(hit.clone()).message(),
            "runtime_retired: container_runtime runc@1.3.5 is retired (CVE); no container was started"
        );
    }
}
