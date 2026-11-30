use super::{Info, Problem};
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
async fn read(stream: impl AsyncRead + Unpin) -> Result<Vec<u8>, std::io::Error> {
    let mut bytes = vec![];
    stream.take(65537).read_to_end(&mut bytes).await?;
    if bytes.len() > 65536 {
        return Err(std::io::Error::other("git output exceeded limit"));
    }
    Ok(bytes)
}
async fn git(repo: &Path, args: &[&str]) -> Result<String, Problem> {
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
        tokio::try_join!(child.wait(), read(stdout), read(stderr))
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
    Ok(String::from_utf8_lossy(&out).trim().into())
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
    if head.len() != 40
        || !head
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Ok(None);
    }
    Ok(Some(Info {
        provider_id: format!("local:{owner}/{name}"),
        branch: branch.into(),
        visibility: "private",
        head,
    }))
}
