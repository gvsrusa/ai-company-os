use crate::JobError;
use aicos_workspace::file::{FileRevision, Operation, file_revision};
use serde_json::Value;
use std::{
    cmp::Ordering,
    fs,
    io::Read,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};

pub(crate) fn refused(msg: impl Into<String>) -> JobError {
    JobError::new("WorkspacePathError", msg)
}
pub fn order(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}
fn blocked(p: &str) -> bool {
    p.split('/')
        .any(|s| matches!(s, ".git" | ".github" | "node_modules"))
}
pub fn normalized(p: &str, dir: bool) -> Result<String, JobError> {
    if p.encode_utf16().count() > 300 || p.is_empty() {
        return Err(refused("path must be 1-300 characters"));
    }
    if p.starts_with('/') || p.contains(['\0', '\\']) {
        return Err(refused("path must be relative"));
    }
    let mut parts = Vec::new();
    for s in p.split('/') {
        match s {
            "" | "." => {}
            ".." if parts.pop().is_some() => {}
            ".." => return Err(refused("path escapes the workspace")),
            _ => parts.push(s),
        }
    }
    let n = parts.join("/");
    if n.is_empty() && dir {
        return Ok(".".into());
    }
    if n.is_empty() || n.starts_with("..") || blocked(&n) {
        return Err(refused(format!(
            "path {} is not allowed",
            p.chars().take(80).collect::<String>()
        )));
    }
    Ok(n)
}
pub fn path(root: &Path, p: &str, dir: bool) -> Result<PathBuf, JobError> {
    let n = normalized(p, dir)?;
    let mut at = root.to_owned();
    for s in n.split('/') {
        if s == "." {
            continue;
        }
        at.push(s);
        match fs::symlink_metadata(&at) {
            Ok(m) if m.is_symlink() => return Err(refused("symlinks are not followed")),
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(at)
}
pub fn revision(root: &Path, p: &str, delete: bool) -> Result<Option<String>, JobError> {
    let n = normalized(p, false)?;
    match file_revision(
        root,
        Path::new(&n),
        &n,
        if delete {
            Operation::Delete
        } else {
            Operation::Write
        },
    )? {
        FileRevision::Missing => Ok(None),
        FileRevision::Digest(d) => Ok(Some(d)),
        FileRevision::Refused(s) => Err(refused(s)),
    }
}
pub fn open(root: &Path, p: &str) -> Result<fs::File, JobError> {
    let f = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path(root, p, false)?)
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                refused("no such file")
            } else {
                e.into()
            }
        })?;
    if !f.metadata()?.is_file() {
        return Err(refused("not a regular file"));
    }
    Ok(f)
}
pub fn read(root: &Path, p: &str) -> Result<Vec<u8>, JobError> {
    let f = open(root, p)?;
    let size = f.metadata()?.len();
    if size > aicos_workspace::MAX_FILE_BYTES as u64 {
        return Err(refused(format!(
            "file is too large to read whole ({size} bytes, at most 200000); read it in parts with maxBytes and cursor"
        )));
    }
    let mut data = Vec::new();
    f.take(200001).read_to_end(&mut data)?;
    if data.len() > 200000 {
        return Err(refused("file is too large"));
    }
    Ok(data)
}
pub fn apply(root: &Path, rel: &str, v: &Value) -> Result<(), JobError> {
    let abs = path(root, rel, false)?;
    if let Some(s) = v.as_str() {
        if s.len() > 200000 {
            return Err(refused("content is too large"));
        }
        if fs::symlink_metadata(&abs).is_ok_and(|m| !m.is_file()) {
            return Err(refused("not a regular file"));
        }
        fs::create_dir_all(abs.parent().unwrap())?;
        use std::io::Write;
        let mut f = fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .create(true)
            .mode(0o644)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(abs)?;
        f.write_all(s.as_bytes())?;
    } else if v.is_null() {
        if revision(root, rel, true)?.is_none() {
            return Ok(());
        }
        fs::remove_file(&abs)?;
        let mut d = abs.parent();
        while let Some(at) = d {
            if at == root || fs::remove_dir(at).is_err() {
                break;
            }
            d = at.parent()
        }
    } else {
        return Err(refused("content must be text"));
    }
    Ok(())
}
pub fn files(root: &Path, p: &str, limit: usize) -> Result<Vec<String>, JobError> {
    let mut todo = vec![path(root, p, true)?];
    let mut out = Vec::new();
    while let Some(d) = todo.pop() {
        for entry in fs::read_dir(d)? {
            let entry = entry?;
            let at = entry.path();
            let rel = at
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .into_owned();
            if blocked(&rel) {
                continue;
            }
            let ty = entry.file_type()?;
            if ty.is_dir() {
                todo.push(at)
            } else if ty.is_file() {
                out.push(rel);
            }
            if out.len() > limit {
                return Err(refused(format!(
                    "{p} holds more than {limit} files; list a subdirectory"
                )));
            }
        }
    }
    out.sort_by(|a, b| order(a, b));
    Ok(out)
}
