use crate::{Executor, JobError, Mutations, repository::Repository};
use aicos_sandbox::runtime::Retirement;
use serde_json::{Value, json};
use std::{path::Path, sync::LazyLock};
use tokio_util::sync::CancellationToken;

static RUNNERS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../packages/domain/src/test-runner-specs.json"
    ))
    .expect("runner specifications")
});

/// ADR-0204: the OCI runtime the deployment requires for sandboxed jobs (`SANDBOX_RUNTIME`).
fn configured_runtime() -> Result<Option<String>, JobError> {
    match std::env::var("SANDBOX_RUNTIME") {
        Ok(r) if r.is_empty() => Ok(None),
        Ok(r) if aicos_sandbox::runtime::valid_name(&r) => Ok(Some(r)),
        Ok(_) => Err(JobError::new(
            "PoolJobFailed",
            "runtime_unavailable: SANDBOX_RUNTIME is not a valid runtime name; no container was started",
        )),
        Err(_) => Ok(None),
    }
}

/// ADR-0204: the components this host would run each offered test runner on, as the container
/// engine reports them (empty when the engine is unavailable or refuses the configured runtime).
pub async fn host_components(runners: &[String]) -> Vec<aicos_sandbox::runtime::Component> {
    let Ok(runtime) = configured_runtime() else {
        return Vec::new();
    };
    let Ok(info) = aicos_sandbox::runtime::engine().await else {
        return Vec::new();
    };
    let mut out: Vec<aicos_sandbox::runtime::Component> = Vec::new();
    for runner in runners {
        let Some(image) = RUNNERS[runner.as_str()]["image"].as_str() else {
            continue;
        };
        let Ok(found) =
            aicos_sandbox::runtime::components(&info, image, runner, runtime.as_deref())
        else {
            return Vec::new();
        };
        for c in found {
            if !out.contains(&c) {
                out.push(c);
            }
        }
    }
    out.truncate(16);
    out
}

/// Run the profile's test runner in the sandbox. Before any container is created, the
/// components that would execute it are taken from the container engine itself; a configured
/// runtime the engine does not offer, or a retired component, refuses the job (non-retryable).
/// The result carries those components (`runtime.components`).
pub async fn sandbox(
    dir: &Path,
    profile: &Value,
    cancel: &CancellationToken,
    retired: &[Retirement],
) -> Result<Value, JobError> {
    sandbox_on(dir, profile, cancel, retired, configured_runtime()?).await
}

async fn sandbox_on(
    dir: &Path,
    profile: &Value,
    cancel: &CancellationToken,
    retired: &[Retirement],
    runtime: Option<String>,
) -> Result<Value, JobError> {
    let name = profile["runner"].as_str().unwrap_or("node_test");
    let spec = RUNNERS
        .get(name)
        .ok_or_else(|| JobError::invalid("unknown test runner"))?;
    let seconds = profile["timeoutSeconds"].as_u64().unwrap_or(120);
    if !(30..=150).contains(&seconds) {
        return Err(JobError::invalid("invalid test timeout"));
    }
    if cancel.is_cancelled() {
        return Err(JobError::new("PoolJobFailed", "the lease ended"));
    }
    let info = tokio::select! {biased;
        _=cancel.cancelled()=>return Err(JobError::new("PoolJobFailed","the lease ended")),
        v=aicos_sandbox::runtime::engine()=>v,
    }
    .map_err(|e| JobError {
        kind: "PoolJobFailed",
        message: e.to_string(),
        retryable: true,
    })?;
    let image = spec["image"].as_str().unwrap_or_default();
    let components = aicos_sandbox::runtime::components(&info, image, name, runtime.as_deref())
        .map_err(|r| JobError::new("PoolJobFailed", r.message()))?;
    if let Some(r) = aicos_sandbox::runtime::retired(&components, retired) {
        return Err(JobError::new(
            "PoolJobFailed",
            aicos_sandbox::runtime::Refusal::Retired(r.clone()).message(),
        ));
    }
    let req=serde_json::from_value(json!({"workspaceDir":dir,"argv":spec["argv"],"image":spec["image"],"env":spec["env"],"timeoutMs":seconds*1000,"runtime":runtime})).map_err(|_|JobError::invalid("invalid test profile"))?;
    let (stop, recv) = tokio::sync::oneshot::channel();
    let mut run = tokio::spawn(aicos_sandbox::run(req, recv));
    let result =
        tokio::select! {biased;_=cancel.cancelled()=>{let _=stop.send(());run.await},v=&mut run=>v}
            .map_err(|_| JobError::new("PoolJobFailed", "sandbox supervisor stopped"))?
            .map_err(|e| JobError::new("PoolJobFailed", e.to_string()))?;
    let mut out = serde_json::to_value(result).expect("serializable sandbox result");
    if out["status"] == "aborted" {
        return Err(JobError::new("PoolJobFailed", "the lease ended"));
    }
    out.as_object_mut().unwrap().remove("status");
    out["runtime"] = json!({"components": components});
    Ok(out)
}

pub async fn execute(
    e: &Executor,
    kind: &str,
    input: &Value,
    cancel: &CancellationToken,
    mutations: &Mutations,
) -> Result<Value, JobError> {
    let repo = || Repository::private(&e.http, &input["repo"], &e.tenant, cancel, mutations);
    let run = input["repo"]["runId"].as_str().unwrap_or_default();
    uuid::Uuid::parse_str(run).map_err(|_| JobError::invalid("invalid run id"))?;
    let dir = e.workspace_root.join(run);
    // Multiple leases, or a replacement process, can refer to the same derived copy. Hold
    // its OS lock across sidecar inspection, materialization, mutation, and use by Docker.
    // The kernel releases it on process exit, including a crash.
    let _guard = if kind == "baseline_tests" {
        None
    } else {
        std::fs::create_dir_all(&e.workspace_root)?;
        use std::os::unix::fs::OpenOptionsExt;
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(e.workspace_root.join(format!("{run}.lock")))?;
        loop {
            if cancel.is_cancelled() {
                return Err(JobError::new("PoolJobFailed", "the lease ended"));
            }
            match lock.try_lock() {
                Ok(()) => break,
                Err(std::fs::TryLockError::WouldBlock) => {
                    tokio::select! {_=cancel.cancelled()=>return Err(JobError::new("PoolJobFailed","the lease ended")),_=tokio::time::sleep(std::time::Duration::from_millis(25))=>{}}
                }
                Err(std::fs::TryLockError::Error(err)) => return Err(err.into()),
            }
        }
        Some(lock)
    };
    match kind {
        "baseline_tests" => {
            let repo = repo()?;
            let profile = &input["testProfile"];
            if !e.runners.iter().any(|x| profile["runner"] == x.as_str()) {
                return Ok(json!({"status":"unsupported","runner":profile["runner"]}));
            }
            let bytes = repo
                .archive(input["commitSha"].as_str().unwrap_or_default())
                .await?;
            tokio::fs::create_dir_all(&e.workspace_root).await?;
            let tmp = tempfile::Builder::new()
                .prefix("baseline-")
                .tempdir_in(&e.workspace_root)?;
            let dir = tmp.path().join("source");
            crate::state::extract(&bytes, &dir, Some(cancel))?;
            let sandbox = sandbox(&dir, profile, cancel, &e.retired()).await?;
            Ok(
                json!({"status":"tested","sandbox":sandbox,"tarballSha256":aicos_workspace::revision(&bytes)}),
            )
        }
        "publish" => crate::publish::run(e, repo()?, &dir, input, cancel).await,
        "prepare_workspace" => {
            let repo = repo()?;
            let (branch, head) = repo.info().await?;
            let c = &input["continuation"];
            let base = if let Some(base) = input["baseSha"].as_str() {
                base.to_owned()
            } else if let Some(n) = c["number"].as_u64() {
                let pr = repo.pull(n).await?;
                if pr["state"] != "open" {
                    return Err(JobError::new(
                        "RepositoryNotReady",
                        format!(
                            "pull request #{n} is closed; a rework continues only from an open pull request"
                        ),
                    ));
                }
                let head = crate::repository::sha(&pr["head"]["sha"])?;
                if c["headSha"] != head {
                    return Err(JobError::new(
                        "RepositoryNotReady",
                        format!("pull request #{n} moved from the reviewed head"),
                    ));
                }
                head
            } else {
                head
            };
            let bytes = repo.archive(&base).await?;
            crate::state::materialize(
                &dir,
                &base,
                &bytes,
                input["writes"].as_array().map(Vec::as_slice).unwrap_or(&[]),
                None,
                None,
            )?;
            crate::state::cache(&dir, &base, &bytes)?;
            Ok(
                json!({"baseSha":base,"defaultBranch":branch,"files":crate::filesystem::files(&dir,".",usize::MAX)?.len(),"tarballSha256":aicos_workspace::revision(&bytes)}),
            )
        }
        "workspace_tool" | "run_tests" => {
            let state = input["workspaceState"].as_str();
            let rec = &input["recovery"];
            if rec.is_object() {
                let state = state.ok_or_else(|| {
                    JobError::invalid(
                        "invalid pool job input: recovery: needs the committed workspace state",
                    )
                })?;
                if !crate::state::current(&dir, state)? {
                    let base = rec["baseSha"].as_str().unwrap_or_default();
                    let digest = rec["tarballSha256"].as_str().unwrap_or_default();
                    let repo = repo()?;
                    let archive = match crate::state::cached(&dir, base, Some(digest)) {
                        Some(a) => a,
                        None => repo.archive(base).await?,
                    };
                    if aicos_workspace::revision(&archive) != digest {
                        return Err(JobError::new(
                            "RepositoryNotReady",
                            format!(
                                "the archive of {} does not match the one the run was prepared from",
                                &base[..12]
                            ),
                        ));
                    }
                    let m = &rec["manifest"];
                    let compact = m.is_object().then_some((state, m));
                    let ops = if compact.is_some() {
                        &rec["files"]
                    } else {
                        &rec["writes"]
                    };
                    crate::state::materialize(
                        &dir,
                        base,
                        &archive,
                        ops.as_array().map(Vec::as_slice).unwrap_or(&[]),
                        compact,
                        Some(state),
                    )?;
                    crate::state::cache(&dir, base, &archive)?;
                }
            }
            let available = match state {
                Some(s) => crate::state::current(&dir, s)?,
                None => dir.is_dir(),
            };
            if !available {
                return Ok(json!({"status":"lost"}));
            }
            if input["name"] == "run_tests" {
                let default = json!({"runner":"node_test","timeoutSeconds":120});
                let p = input
                    .get("testProfile")
                    .filter(|p| p.is_object())
                    .unwrap_or(&default);
                if !e.runners.iter().any(|n| p["runner"] == n.as_str()) {
                    return Ok(json!({"status":"unsupported","runner":p["runner"]}));
                }
                return Ok(
                    json!({"status":"tested","sandbox":sandbox(&dir,p,cancel,&e.retired()).await?}),
                );
            }
            match crate::actions::run(&dir, input) {
                Err(err) if err.kind == "WorkspacePathError" => {
                    Ok(json!({"status":"error","message":err.message}))
                }
                result => result,
            }
        }
        _ => Err(JobError::invalid("unknown private activity")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn docker_up() -> bool {
        std::process::Command::new("docker")
            .arg("info")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
    fn workspace() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("ok.test.mjs"),
            "import test from 'node:test';\ntest('ok', () => {});\n",
        )
        .unwrap();
        dir
    }
    const PROFILE: &str = r#"{"runner":"node_test","timeoutSeconds":60}"#;

    /// ADR-0204: refusals happen before any container is created; a real run reports what
    /// executed it as the container engine describes itself.
    #[tokio::test]
    async fn refuses_retired_and_unavailable_runtimes_and_reports_what_ran() {
        if !docker_up() {
            eprintln!("docker unavailable; skipped");
            return;
        }
        let dir = workspace();
        let profile: Value = serde_json::from_str(PROFILE).unwrap();
        let cancel = CancellationToken::new();
        let image = RUNNERS["node_test"]["image"].as_str().unwrap();
        let started = std::time::Instant::now();
        let e = sandbox_on(
            dir.path(),
            &profile,
            &cancel,
            &[],
            Some("aicos-no-such-runtime".into()),
        )
        .await
        .unwrap_err();
        assert!(
            e.message.starts_with("runtime_unavailable:"),
            "{}",
            e.message
        );
        assert!(!e.retryable);
        let retired = [Retirement {
            kind: "sandbox_image".into(),
            version: image.into(),
            reason: "test retirement".into(),
        }];
        let e = sandbox_on(dir.path(), &profile, &cancel, &retired, None)
            .await
            .unwrap_err();
        assert!(
            e.message
                .starts_with("runtime_retired: sandbox_image node:22-trixie-slim@sha256:"),
            "{}",
            e.message
        );
        assert!(e.message.ends_with("no container was started"));
        assert!(!e.retryable);
        // Neither refusal waited for a container.
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
        let out = sandbox_on(dir.path(), &profile, &cancel, &[], None)
            .await
            .unwrap_or_else(|e| panic!("{}", e.message));
        assert_eq!(out["exitCode"], 0, "{out}");
        let kinds: Vec<&str> = out["runtime"]["components"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["kind"].as_str().unwrap())
            .collect();
        assert_eq!(
            kinds,
            [
                "sandbox_image",
                "test_runner",
                "container_engine",
                "container_runtime",
                "host_kernel"
            ]
        );
        assert_eq!(out["runtime"]["components"][0]["version"], image);
    }
}
