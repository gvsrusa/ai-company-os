use crate::{JobError, filesystem as ws};
use aicos_workspace::revision;
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use tokio_util::sync::CancellationToken;

pub fn initial(base: &str) -> String {
    revision(format!("workspace {base}\n").as_bytes())
}
pub fn next(state: &str, path: &str, digest: Option<&str>) -> String {
    revision(format!("{state}\n{path}\0{}\n", digest.unwrap_or("absent")).as_bytes())
}
pub fn digest(value: &Value) -> Option<String> {
    value.as_str().map(|s| revision(s.as_bytes()))
}
fn sibling(dir: &Path, suffix: &str) -> PathBuf {
    let mut path = dir.as_os_str().to_owned();
    path.push(suffix);
    PathBuf::from(path)
}
fn atomic(dest: &Path, bytes: &[u8]) -> Result<(), JobError> {
    let mut t = tempfile::NamedTempFile::new_in(dest.parent().unwrap())?;
    t.write_all(bytes)?;
    t.as_file().sync_all()?;
    t.persist(dest).map_err(|e| e.error)?;
    Ok(())
}
fn sidecar(dir: &Path) -> PathBuf {
    sibling(dir, ".state.json")
}
fn record(dir: &Path, state: &str, pending: Value) -> Result<(), JobError> {
    atomic(
        &sidecar(dir),
        &serde_json::to_vec(&json!({"v":1,"state":state,"pending":pending})).unwrap(),
    )
}
pub fn current(dir: &Path, state: &str) -> Result<bool, JobError> {
    if !dir.is_dir() {
        return Ok(false);
    }
    let Some(s) = fs::read(sidecar(dir))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
    else {
        return Ok(false);
    };
    if s["v"] != 1 {
        return Ok(false);
    }
    if s["pending"].is_object() {
        if s["pending"]["state"] != state {
            return Ok(false);
        }
        record(dir, state, Value::Null)?;
        return Ok(true);
    }
    Ok(s["pending"].is_null() && s["state"] == state)
}
pub fn pending(dir: &Path, state: &str, path: &str, v: &Value) -> Result<(), JobError> {
    let sha = digest(v);
    let after = next(state, path, sha.as_deref());
    record(dir, state, json!({"path":path,"sha256":sha,"state":after}))
}
/// ADR-0204: bounded extraction. A refusal (limit, link, special file, timeout or
/// cancellation) is `RepositoryNotReady` with the archive's stable code; nothing is installed.
pub fn extract(
    bytes: &[u8],
    to: &Path,
    cancel: Option<&CancellationToken>,
) -> Result<aicos_workspace::archive::Manifest, JobError> {
    let cancelled = || cancel.is_some_and(CancellationToken::is_cancelled);
    aicos_workspace::archive::extract_with(
        bytes,
        to,
        0o022,
        &aicos_workspace::archive::Limits::default(),
        &cancelled,
    )
    .map_err(archive_error)
}
pub fn archive_error(e: aicos_workspace::archive::ArchiveError) -> JobError {
    use aicos_workspace::archive::ArchiveError;
    match e {
        ArchiveError::Interrupted => JobError::new("PoolJobFailed", "the lease ended"),
        ArchiveError::Io(e) => JobError::new("RepositoryNotReady", e.to_string()),
        refusal => JobError::new(
            "RepositoryNotReady",
            format!("{} ({})", refusal.message(), refusal.code()),
        ),
    }
}
pub fn cache(dir: &Path, base: &str, bytes: &[u8]) -> Result<(), JobError> {
    atomic(&sibling(dir, &format!(".base-{base}.tgz")), bytes)
}
pub fn cached(dir: &Path, base: &str, expected: Option<&str>) -> Option<Vec<u8>> {
    if !crate::repository::valid_sha(base) {
        return None;
    }
    fs::read(sibling(dir, &format!(".base-{base}.tgz")))
        .ok()
        .filter(|b| expected.is_none_or(|h| revision(b) == h))
}
fn normalize_error(mut e: JobError) -> JobError {
    if e.kind == "WorkspacePathError" {
        e.kind = "RepositoryNotReady"
    }
    e
}
fn entries(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn validate_manifest(base: &str, state: &str, m: &Value, files: &[Value]) -> Result<(), JobError> {
    let invalid = |s| JobError::new("RepositoryNotReady", s);
    if m["baseSha"] != base || m["state"] != state {
        return Err(JobError::invalid(
            "invalid pool job input: recovery.manifest: not for the run's base and committed state",
        ));
    }
    let mut latest = serde_json::Map::new();
    let mut derived = initial(base);
    for op in entries(&m["history"]) {
        let p = op["path"]
            .as_str()
            .ok_or_else(|| invalid("invalid history path"))?;
        if p != ws::normalized(p, false)? {
            return Err(invalid("invalid history path"));
        }
        derived = next(&derived, p, op["sha256"].as_str());
        latest.insert(p.into(), op["sha256"].clone());
    }
    if derived != state {
        return Err(invalid("the manifest history does not derive its state"));
    }
    let latest: Vec<Value> = latest
        .into_iter()
        .map(|(p, d)| json!({"path":p,"sha256":d}))
        .collect();
    if latest != entries(&m["files"]) {
        return Err(invalid(
            "the manifest files are not the history's latest writes",
        ));
    }
    if files.len() != latest.len()
        || files
            .iter()
            .zip(&latest)
            .any(|(f, l)| f["path"] != l["path"] || json!(digest(&f["content"])) != l["sha256"])
    {
        return Err(invalid("the files do not match the manifest"));
    }
    Ok(())
}
pub fn materialize(
    dir: &Path,
    base: &str,
    archive: &[u8],
    ops: &[Value],
    compact: Option<(&str, &Value)>,
    expected: Option<&str>,
) -> Result<aicos_workspace::archive::Manifest, JobError> {
    if let Some((state, m)) = compact {
        validate_manifest(base, state, m, ops).map_err(normalize_error)?
    }
    let parent = dir.parent().unwrap();
    fs::create_dir_all(parent)?;
    let tmp = tempfile::Builder::new()
        .prefix(".build-")
        .tempdir_in(parent)?;
    let fresh = tmp.path().join("source");
    let manifest = extract(archive, &fresh, None)?;
    let mut state = initial(base);
    for f in ops {
        let path = ws::normalized(f["path"].as_str().unwrap_or_default(), false)
            .map_err(normalize_error)?;
        ws::apply(&fresh, &path, &f["content"]).map_err(normalize_error)?;
        state = next(&state, &path, digest(&f["content"]).as_deref());
    }
    if let Some((full, m)) = compact {
        for f in entries(&m["files"]) {
            let p = f["path"].as_str().unwrap();
            if f["sha256"].is_null() {
                if ws::path(&fresh, p, false)?.is_file() {
                    return Err(JobError::new(
                        "RepositoryNotReady",
                        "the rebuilt copy still holds a deleted file",
                    ));
                }
            } else if json!(ws::revision(&fresh, p, false)?) != f["sha256"] {
                return Err(JobError::new(
                    "RepositoryNotReady",
                    "the rebuilt copy does not match the manifest",
                ));
            }
        }
        state = full.to_owned();
    }
    if expected.is_some_and(|e| e != state) {
        return Err(JobError::new(
            "RepositoryNotReady",
            "the rebuilt working copy does not hold the run's committed state",
        ));
    }
    match fs::remove_file(sidecar(dir)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
        _ => {}
    }
    if dir.exists() {
        fs::remove_dir_all(dir)?
    }
    fs::rename(fresh, dir)?;
    record(dir, &state, Value::Null)?;
    Ok(manifest)
}
