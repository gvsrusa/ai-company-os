use crate::{Executor, JobError, Mutations, repository::Repository};
use serde_json::{Value, json};
use std::{path::Path, sync::LazyLock};
use tokio_util::sync::CancellationToken;

static RUNNERS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../packages/domain/src/test-runner-specs.json"
    ))
    .expect("runner specifications")
});

pub async fn sandbox(
    dir: &Path,
    profile: &Value,
    cancel: &CancellationToken,
) -> Result<Value, JobError> {
    let name = profile["runner"].as_str().unwrap_or("node_test");
    let spec = RUNNERS
        .get(name)
        .ok_or_else(|| JobError::invalid("unknown test runner"))?;
    let seconds = profile["timeoutSeconds"].as_u64().unwrap_or(120);
    if !(30..=150).contains(&seconds) {
        return Err(JobError::invalid("invalid test timeout"));
    }
    let req=serde_json::from_value(json!({"workspaceDir":dir,"argv":spec["argv"],"image":spec["image"],"env":spec["env"],"timeoutMs":seconds*1000})).map_err(|_|JobError::invalid("invalid test profile"))?;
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
            aicos_workspace::archive::extract(&bytes, &dir, 0o022).map_err(|e| {
                JobError::new(
                    "RepositoryNotReady",
                    match e {
                        aicos_workspace::archive::ArchiveError::Refused(s) => s.to_owned(),
                        aicos_workspace::archive::ArchiveError::Io(e) => e.to_string(),
                    },
                )
            })?;
            let sandbox = sandbox(&dir, profile, cancel).await?;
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
                return Ok(json!({"status":"tested","sandbox":sandbox(&dir,p,cancel).await?}));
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
