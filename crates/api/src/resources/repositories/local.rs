use super::{COMPARE_LIMIT, CommitRange, CompareFailure, Info, Problem, valid_sha};
use regex::Regex;
use std::{
    ffi::OsStr,
    path::{Path, PathBuf},
    process::Stdio,
    sync::LazyLock,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};

static OWNER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9-]{0,38}$").unwrap());
static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._-]{1,100}$").unwrap());
static BRANCH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$").unwrap());
fn unavailable() -> Problem {
    Problem::NotReadyDetail(
        "The local git repository is unavailable right now. Try again shortly.".into(),
    )
}

async fn path(root: &str, owner: &str, name: &str) -> Result<Option<PathBuf>, Problem> {
    if !OWNER.is_match(owner) || !NAME.is_match(name) || name.contains("..") || name == "." {
        return Err(Problem::ResourceConflict(
            "The local git repository refused the request: invalid repository name",
        ));
    }
    let root = tokio::fs::canonicalize(root)
        .await
        .map_err(|_| Problem::Internal)?;
    for candidate in [
        root.join(owner).join(name),
        root.join(owner).join(format!("{name}.git")),
    ] {
        let Ok(real) = tokio::fs::canonicalize(candidate).await else {
            continue;
        };
        if !tokio::fs::metadata(&real).await.is_ok_and(|m| m.is_dir()) {
            continue;
        }
        return Ok((real.starts_with(&root) && real != root).then_some(real));
    }
    Ok(None)
}
async fn read(stream: impl AsyncRead + Unpin, max: usize) -> Result<Vec<u8>, std::io::Error> {
    let mut bytes = vec![];
    stream
        .take((max + 1) as u64)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() > max {
        return Err(std::io::Error::other("git output exceeded limit"));
    }
    Ok(bytes)
}
async fn git(repo: &Path, args: &[&str]) -> Result<String, Problem> {
    let bytes = git_bytes(repo, args, 65536).await?;
    Ok(String::from_utf8_lossy(&bytes).trim().into())
}
async fn git_bytes(repo: &Path, args: &[&str], max: usize) -> Result<Vec<u8>, Problem> {
    let mut command = Command::new("git");
    command
        .env_clear()
        .env(
            "PATH",
            std::env::var_os("PATH")
                .as_deref()
                .unwrap_or(OsStr::new("/usr/bin:/bin")),
        )
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LC_ALL", "C")
        .env("GIT_CEILING_DIRECTORIES", repo.parent().unwrap_or(repo))
        .args([
            "-c",
            "core.fsmonitor=false",
            "-c",
            "protocol.allow=never",
            "-C",
        ])
        .arg(repo)
        .args(args)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|_| unavailable())?;
    let stdout = child.stdout.take().ok_or(Problem::Internal)?;
    let stderr = child.stderr.take().ok_or(Problem::Internal)?;
    let (status, out, err) = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::try_join!(child.wait(), read(stdout, max), read(stderr, 65536))
    })
    .await
    .map_err(|_| unavailable())?
    .map_err(|_| unavailable())?;
    if !status.success() {
        let msg = String::from_utf8_lossy(&err);
        return Err(Problem::LifecycleConflict(
            format!(
                "The local git repository refused the request: local git failed: {}",
                msg.trim().chars().take(200).collect::<String>()
            )
            .trim_end()
            .into(),
        ));
    }
    Ok(out)
}
pub(super) async fn observe(
    root: Option<&str>,
    owner: &str,
    name: &str,
) -> Result<Option<Info>, Problem> {
    let root=root.ok_or(Problem::ResourceConflict("Local git repositories are disabled on this deployment (ALLOW_LOCAL_GIT_REPOSITORIES, LOCAL_GIT_ROOT)."))?;
    let Some(repo) = path(root, owner, name).await? else {
        return Ok(None);
    };
    let reference = git(&repo, &["symbolic-ref", "-q", "HEAD"])
        .await
        .unwrap_or_default();
    let Some(branch) = reference
        .strip_prefix("refs/heads/")
        .filter(|s| BRANCH.is_match(s))
    else {
        return Ok(None);
    };
    let head = git(
        &repo,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{reference}^{{commit}}"),
        ],
    )
    .await?;
    if !valid_sha(&head) {
        return Ok(None);
    }
    Ok(Some(Info {
        provider_id: format!("local:{owner}/{name}"),
        branch: branch.into(),
        visibility: "private",
        head,
    }))
}

pub(in crate::resources) async fn compare(
    root: &str,
    owner: &str,
    name: &str,
    base: &str,
    head: &str,
) -> Result<CommitRange, CompareFailure> {
    if !valid_sha(head) || !valid_sha(base) {
        return Err(CompareFailure::Refused("invalid sha".into()));
    }
    let repo = path(root, owner, name)
        .await
        .map_err(|p| match p {
            Problem::ResourceConflict(_) => {
                CompareFailure::Refused("invalid repository name".into())
            }
            _ => CompareFailure::Unavailable,
        })?
        .ok_or(CompareFailure::MissingRevision)?;
    for sha in [base, head] {
        git(
            &repo,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{sha}^{{commit}}"),
            ],
        )
        .await
        .map_err(|_| CompareFailure::MissingRevision)?;
    }
    let counts = git(
        &repo,
        &[
            "rev-list",
            "--left-right",
            "--count",
            &format!("{base}...{head}"),
        ],
    )
    .await
    .map_err(|_| CompareFailure::Unavailable)?;
    let counts: Vec<_> = counts
        .split_whitespace()
        .map(str::parse::<u64>)
        .collect::<Result<_, _>>()
        .map_err(|_| CompareFailure::Unavailable)?;
    let [behind, ahead] = counts[..] else {
        return Err(CompareFailure::Unavailable);
    };
    let merge_base = git(&repo, &["merge-base", base, head])
        .await
        .ok()
        .filter(|s| valid_sha(s));
    let listed = git(
        &repo,
        &[
            "rev-list",
            &format!("--max-count={COMPARE_LIMIT}"),
            &format!("{base}..{head}"),
        ],
    )
    .await
    .map_err(|_| CompareFailure::Unavailable)?;
    let commits: Vec<_> = listed
        .lines()
        .rev()
        .filter(|s| valid_sha(s))
        .map(String::from)
        .collect();
    let status = match (ahead, behind) {
        (0, 0) => "identical",
        (_, 0) => "ahead",
        (0, _) => "behind",
        _ => "diverged",
    };
    Ok(CommitRange {
        status: status.into(),
        ahead,
        behind,
        merge_base,
        truncated: (commits.len() as u64) < ahead,
        commits,
    })
}

pub(super) async fn file(
    root: &str,
    owner: &str,
    name: &str,
    path_in_repo: &str,
    reference: &str,
) -> Result<Option<super::file::Blob>, String> {
    let Some(repo) = path(root, owner, name)
        .await
        .map_err(|p| p.description().2.to_owned())?
    else {
        return Ok(None);
    };
    let rev = if valid_sha(reference) {
        reference.to_string()
    } else {
        format!("refs/heads/{reference}")
    };
    let object = format!("{rev}:{path_in_repo}");
    let kind = match git(&repo, &["cat-file", "-t", &object]).await {
        Ok(kind) => kind,
        Err(p) => {
            let msg = p.description().2.to_lowercase();
            if [
                "not a git repository",
                "does not exist",
                "exists on disk, but not in",
                "invalid object name",
                "bad revision",
                "unknown revision",
                "not a valid object name",
            ]
            .iter()
            .any(|s| msg.contains(s))
            {
                return Ok(None);
            }
            return Err(p.description().2.to_owned());
        }
    };
    if kind != "blob" {
        return Ok(None);
    }
    let sha = git(&repo, &["rev-parse", "--verify", &object])
        .await
        .map_err(|p| p.description().2.to_owned())?;
    if !valid_sha(&sha) {
        return Err("unreadable blob id".into());
    }
    let size = git(&repo, &["cat-file", "-s", &sha])
        .await
        .map_err(|p| p.description().2.to_owned())?
        .parse::<usize>()
        .map_err(|_| "unreadable file size".to_string())?;
    if size > super::file::MAX_BYTES {
        return Err("file exceeds 1 MB".into());
    }
    let content = git_bytes(&repo, &["cat-file", "blob", &sha], size)
        .await
        .map_err(|p| p.description().2.to_owned())?;
    Ok(Some(super::file::Blob { sha, content }))
}
