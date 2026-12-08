//! ADR-0219: an installation's private folder roots. The host path of a root never leaves this
//! machine; the platform names a root by an opaque handle and a path relative to it. Every path
//! is resolved one component at a time with `openat(O_NOFOLLOW)` from the root's descriptor, so a
//! symlink, a special file or `..` can never reach outside the root.
use ring::digest::{SHA256, digest};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    ffi::{CStr, CString},
    fs,
    io::{Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::fs::{DirBuilderExt, MetadataExt},
    },
    path::{Path, PathBuf},
};

/// A preview shows at most this many bytes of UTF-8 text.
pub const PREVIEW_BYTES: usize = 65536;
/// Files above this size are not captured (the whole file is hashed and kept as a snapshot).
pub const CAPTURE_BYTES: u64 = 16 * 1024 * 1024;
/// A listing returns at most this many direct children.
pub const MANIFEST_ENTRIES: usize = 100;
const SCAN_ENTRIES: usize = 10_000;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Root {
    pub handle: String,
    pub label: String,
    pub path: PathBuf,
    pub generation: i32,
    /// ADR-0226: this root accepts reviewed file-batch publication on this (dedicated) host.
    /// Absent: read-only.
    #[serde(default)]
    pub write: bool,
}

/// Roots from the operator's JSON file: `[{"handle","label","path","generation"}]`.
pub fn load(file: &Path) -> anyhow::Result<Vec<Root>> {
    let roots: Vec<Root> = serde_json::from_slice(&fs::read(file)?)?;
    let mut seen = std::collections::HashSet::new();
    for r in &roots {
        anyhow::ensure!(
            r.handle
                .parse::<uuid::Uuid>()
                .is_ok_and(|u| u.hyphenated().to_string() == r.handle),
            "folder root handle must be a lowercase UUID"
        );
        anyhow::ensure!(
            seen.insert(&r.handle),
            "folder root handle {} repeats",
            r.handle
        );
        anyhow::ensure!(
            r.generation >= 1,
            "folder root generation must be at least 1"
        );
        anyhow::ensure!(
            r.path.is_absolute() && fs::metadata(&r.path)?.is_dir(),
            "folder root {} must be an absolute directory",
            r.handle
        );
    }
    Ok(roots)
}

/// How a read ends: a result for the platform (preview text included, which the API relays and
/// never stores) or a failure outcome with a reason that names no host path.
#[derive(Debug, PartialEq)]
pub enum Answer {
    Result(Value),
    Fail(&'static str, String),
}

fn fail(outcome: &'static str, reason: &str) -> Answer {
    Answer::Fail(outcome, reason.to_owned())
}

fn io_fail(e: &std::io::Error) -> Answer {
    match e.raw_os_error() {
        Some(libc::ENOENT | libc::ENOTDIR) => fail("missing", "No such file or folder."),
        Some(libc::ELOOP | libc::EMLINK) => fail("refused", "Symbolic links are not followed."),
        Some(libc::EACCES | libc::EPERM) => fail("refused", "The installation cannot read it."),
        _ => fail("refused", "The installation could not open it."),
    }
}

/// A relative path the platform sent: non-empty components, no `.`/`..`, backslash or NUL.
pub(crate) fn components(rel: &str) -> Option<Vec<&str>> {
    if rel.is_empty() {
        return Some(vec![]);
    }
    let parts: Vec<&str> = rel.split('/').collect();
    parts
        .iter()
        .all(|c| !c.is_empty() && *c != "." && *c != ".." && !c.contains(['\\', '\0']))
        .then_some(parts)
}

pub(crate) fn openat(dir: &OwnedFd, name: &str, flags: i32) -> std::io::Result<OwnedFd> {
    let c = CString::new(name).map_err(|_| std::io::Error::from_raw_os_error(libc::ENOENT))?;
    // SAFETY: valid descriptor and NUL-terminated name; the result is checked before use.
    let fd = unsafe { libc::openat(dir.as_raw_fd(), c.as_ptr(), flags | libc::O_CLOEXEC) };
    if fd < 0 {
        let e = std::io::Error::last_os_error();
        // macOS reports a link met with O_DIRECTORY as ENOTDIR: name it a link.
        // SAFETY: zeroed stat is a valid out-parameter; links are not followed.
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if e.raw_os_error() == Some(libc::ENOTDIR)
            && unsafe {
                libc::fstatat(
                    dir.as_raw_fd(),
                    c.as_ptr(),
                    &mut st,
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            } == 0
            && st.st_mode & libc::S_IFMT == libc::S_IFLNK
        {
            return Err(std::io::Error::from_raw_os_error(libc::ELOOP));
        }
        return Err(e);
    }
    // SAFETY: fd is a fresh descriptor we own.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

/// The directory at `parts` under the root, every step without following links.
pub(crate) fn directory(root: &Root, parts: &[&str]) -> std::io::Result<OwnedFd> {
    let mut fd: OwnedFd = fs::File::open(&root.path)?.into();
    for part in parts {
        fd = openat(
            &fd,
            part,
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
        )?;
    }
    Ok(fd)
}

fn manifest(root: &Root, rel: &str) -> Answer {
    let Some(parts) = components(rel) else {
        return fail("refused", "The path is not inside the folder.");
    };
    let dir = match directory(root, &parts) {
        Ok(d) => d,
        Err(e) => return io_fail(&e),
    };
    let mut names = Vec::new();
    let mut scanned_all = true;
    // SAFETY: dup gives fdopendir its own descriptor, which closedir releases.
    let stream = unsafe { libc::fdopendir(libc::dup(dir.as_raw_fd())) };
    if stream.is_null() {
        return io_fail(&std::io::Error::last_os_error());
    }
    loop {
        // SAFETY: stream is open until closedir below.
        let entry = unsafe { libc::readdir(stream) };
        if entry.is_null() {
            break;
        }
        if names.len() >= SCAN_ENTRIES {
            scanned_all = false;
            break;
        }
        // SAFETY: d_name is NUL-terminated within the entry.
        let name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
        if let Ok(n) = name.to_str()
            && n != "."
            && n != ".."
            && !n.chars().any(|c| c.is_control() || c == '\\')
        {
            names.push(n.to_owned());
        }
    }
    // SAFETY: closes the stream and its dup'd descriptor.
    unsafe { libc::closedir(stream) };
    names.sort();
    let mut entries = Vec::new();
    for n in &names {
        let c = CString::new(n.as_str()).unwrap_or_default();
        // SAFETY: zeroed stat is a valid out-parameter for fstatat.
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        // SAFETY: valid descriptor, name and buffer; links are not followed.
        if unsafe {
            libc::fstatat(
                dir.as_raw_fd(),
                c.as_ptr(),
                &mut st,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } != 0
        {
            continue;
        }
        let name = if rel.is_empty() {
            n.clone()
        } else {
            format!("{rel}/{n}")
        };
        if name.len() > 300 {
            continue;
        }
        // Links and special files are not listed: they cannot be read.
        match st.st_mode & libc::S_IFMT {
            libc::S_IFREG => {
                entries.push(json!({"name": name, "kind": "file", "sizeBytes": st.st_size}))
            }
            libc::S_IFDIR => {
                entries.push(json!({"name": name, "kind": "directory", "sizeBytes": null}))
            }
            _ => {}
        }
    }
    let truncated = !scanned_all || entries.len() > MANIFEST_ENTRIES;
    entries.truncate(MANIFEST_ENTRIES);
    Answer::Result(json!({"directory": rel, "truncated": truncated, "entries": entries}))
}

/// The preview of captured bytes: the longest valid UTF-8 prefix within the preview window.
fn preview(bytes: &[u8], digest_text: String) -> Answer {
    let window = &bytes[..bytes.len().min(PREVIEW_BYTES)];
    if window.contains(&0) {
        return fail("unsupported", "Binary files are not previewed.");
    }
    let text = match std::str::from_utf8(window) {
        Ok(t) => t,
        // Cut inside a character at the window's end: keep the complete ones.
        Err(e) if e.error_len().is_none() && window.len() < bytes.len() => {
            std::str::from_utf8(&window[..e.valid_up_to()]).unwrap_or_default()
        }
        Err(_) => return fail("unsupported", "Only UTF-8 text files are previewed."),
    };
    Answer::Result(json!({
        "digest": digest_text,
        "sizeBytes": bytes.len(),
        "previewBytes": text.len(),
        "truncated": text.len() < bytes.len(),
        "text": text,
    }))
}

pub(crate) fn sha(bytes: &[u8]) -> String {
    format!("sha256:{}", hex::encode(digest(&SHA256, bytes).as_ref()))
}

fn snapshot_path(state: &Path, root: &Root, digest_text: &str) -> Option<PathBuf> {
    let hex = digest_text.strip_prefix("sha256:")?;
    (hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| state.join("folder-snapshots").join(&root.handle).join(hex))
}

/// Keep the reviewed revision so a pin can be reopened later: written once, owner-only.
fn keep(state: &Path, root: &Root, digest_text: &str, bytes: &[u8]) -> std::io::Result<()> {
    let Some(path) = snapshot_path(state, root, digest_text) else {
        return Ok(());
    };
    if path.exists() {
        return Ok(());
    }
    let dir = path.parent().unwrap_or(state);
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?; // created 0600
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    match tmp.persist_noclobber(&path) {
        Ok(_) => Ok(()),
        Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(e.error),
    }
}

fn capture(root: &Root, state: &Path, rel: &str) -> Answer {
    let Some(parts) = components(rel).filter(|p| !p.is_empty()) else {
        return fail("refused", "The path is not a file inside the folder.");
    };
    let (name, dirs) = parts.split_last().unwrap_or((&"", &[]));
    let file = match directory(root, dirs).and_then(|d| {
        openat(
            &d,
            name,
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
        )
    }) {
        Ok(f) => fs::File::from(f),
        Err(e) => return io_fail(&e),
    };
    let Ok(before) = file.metadata() else {
        return fail("refused", "The installation could not read it.");
    };
    if !before.file_type().is_file() {
        return fail("refused", "Only regular files are previewed.");
    }
    if before.len() > CAPTURE_BYTES {
        return fail("unsupported", "Files over 16 MiB are not previewed.");
    }
    let mut bytes = Vec::with_capacity(before.len() as usize);
    if (&file)
        .take(CAPTURE_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return fail("refused", "The installation could not read it.");
    }
    let changed = match file.metadata() {
        Ok(after) => {
            after.ino() != before.ino()
                || after.len() != before.len()
                || after.mtime() != before.mtime()
                || after.mtime_nsec() != before.mtime_nsec()
                || bytes.len() as u64 != before.len()
        }
        Err(_) => true,
    };
    if changed {
        return fail("changed", "The file changed while it was read; try again.");
    }
    let d = sha(&bytes);
    let answer = preview(&bytes, d.clone());
    if matches!(answer, Answer::Result(_)) && keep(state, root, &d, &bytes).is_err() {
        return fail(
            "refused",
            "The installation could not keep the reviewed revision.",
        );
    }
    answer
}

fn reopen(root: &Root, state: &Path, expected: &str) -> Answer {
    let Some(path) = snapshot_path(state, root, expected) else {
        return fail("refused", "The pinned digest is malformed.");
    };
    match fs::read(&path) {
        Ok(bytes) if sha(&bytes) == expected => preview(&bytes, expected.to_owned()),
        Ok(_) => fail(
            "changed",
            "The kept revision no longer matches the pinned digest.",
        ),
        Err(_) => fail(
            "expired",
            "This installation no longer keeps the pinned revision.",
        ),
    }
}

/// Answer one leased read for the root its input names.
pub fn answer(roots: &[Root], state: &Path, input: &Value) -> Answer {
    let handle = input["handle"].as_str();
    let Some(root) = roots.iter().find(|r| Some(r.handle.as_str()) == handle) else {
        return fail("missing", "This installation no longer serves that folder.");
    };
    let rel = input["path"].as_str().unwrap_or("");
    match input["kind"].as_str() {
        Some("manifest" | "preview")
            if input["generation"].as_i64() != Some(root.generation.into()) =>
        {
            fail("changed", "The folder was reconfigured; list it again.")
        }
        Some("manifest") => manifest(root, rel),
        Some("preview") => capture(root, state, rel),
        Some("pinned") => reopen(root, state, input["expectedDigest"].as_str().unwrap_or("")),
        _ => fail(
            "unsupported",
            "This installation does not answer that kind of read.",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};

    fn setup() -> (tempfile::TempDir, tempfile::TempDir, Vec<Root>) {
        let dir = tempfile::tempdir().unwrap();
        let state = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("docs")).unwrap();
        fs::write(dir.path().join("docs/readme.md"), "# Hello\n").unwrap();
        fs::write(dir.path().join("docs/blob.bin"), [0u8, 1, 2]).unwrap();
        fs::write(dir.path().join("top.txt"), "top").unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret"), "secret").unwrap();
        symlink(outside.path().join("secret"), dir.path().join("docs/link")).unwrap();
        symlink(outside.path(), dir.path().join("escape")).unwrap();
        let root = Root {
            handle: uuid::Uuid::new_v4().to_string(),
            label: "Docs".into(),
            path: dir.path().to_owned(),
            generation: 1,
            write: false,
        };
        std::mem::forget(outside);
        (dir, state, vec![root])
    }

    fn input(roots: &[Root], kind: &str, path: &str) -> Value {
        json!({"handle": roots[0].handle, "generation": 1, "kind": kind, "path": path})
    }

    #[test]
    fn manifests_list_direct_children_without_links() {
        let (_d, s, roots) = setup();
        let Answer::Result(m) = answer(&roots, s.path(), &input(&roots, "manifest", "")) else {
            panic!()
        };
        let names: Vec<&str> = m["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["docs", "top.txt"]);
        let Answer::Result(m) = answer(&roots, s.path(), &input(&roots, "manifest", "docs")) else {
            panic!()
        };
        assert_eq!(
            m["entries"][1],
            json!({"name":"docs/readme.md","kind":"file","sizeBytes":8})
        );
        assert_eq!(m["entries"].as_array().unwrap().len(), 2);
        assert_eq!(m["truncated"], false);
    }

    #[test]
    fn manifests_cap_at_one_hundred_entries() {
        let (d, s, roots) = setup();
        fs::create_dir(d.path().join("many")).unwrap();
        for i in 0..105 {
            fs::write(d.path().join(format!("many/{i:03}")), "x").unwrap();
        }
        let Answer::Result(m) = answer(&roots, s.path(), &input(&roots, "manifest", "many")) else {
            panic!()
        };
        assert_eq!(m["entries"].as_array().unwrap().len(), 100);
        assert_eq!(m["truncated"], true);
    }

    #[test]
    fn links_traversal_and_special_paths_are_refused() {
        let (_d, s, roots) = setup();
        assert_eq!(
            answer(&roots, s.path(), &input(&roots, "preview", "docs/link")).outcome(),
            "refused"
        );
        assert_eq!(
            answer(&roots, s.path(), &input(&roots, "manifest", "escape")).outcome(),
            "refused"
        );
        assert_eq!(
            answer(&roots, s.path(), &input(&roots, "preview", "escape/secret")).outcome(),
            "refused"
        );
        assert_eq!(
            answer(&roots, s.path(), &input(&roots, "preview", "../x")).outcome(),
            "refused"
        );
        assert_eq!(
            answer(&roots, s.path(), &input(&roots, "preview", "docs")).outcome(),
            "refused"
        );
        assert_eq!(
            answer(&roots, s.path(), &input(&roots, "preview", "nope.txt")).outcome(),
            "missing"
        );
        assert_eq!(
            answer(&roots, s.path(), &input(&roots, "preview", "docs/blob.bin")).outcome(),
            "unsupported"
        );
    }

    #[test]
    fn previews_keep_an_owner_only_snapshot_that_pins_reopen() {
        let (d, s, roots) = setup();
        let Answer::Result(p) = answer(
            &roots,
            s.path(),
            &input(&roots, "preview", "docs/readme.md"),
        ) else {
            panic!()
        };
        assert_eq!(p["text"], "# Hello\n");
        assert_eq!(p["previewBytes"], 8);
        assert_eq!(p["truncated"], false);
        let digest = p["digest"].as_str().unwrap().to_owned();
        let kept = snapshot_path(s.path(), &roots[0], &digest).unwrap();
        assert_eq!(
            fs::metadata(&kept).unwrap().permissions().mode() & 0o777,
            0o600
        );
        fs::write(d.path().join("docs/readme.md"), "# Changed\n").unwrap();
        let mut pinned = input(&roots, "pinned", "docs/readme.md");
        pinned["expectedDigest"] = json!(digest);
        let Answer::Result(r) = answer(&roots, s.path(), &pinned) else {
            panic!()
        };
        assert_eq!(r["text"], "# Hello\n");
        fs::remove_file(&kept).unwrap();
        assert_eq!(answer(&roots, s.path(), &pinned).outcome(), "expired");
    }

    #[test]
    fn long_text_is_cut_at_a_character_boundary() {
        let bytes = "é".repeat(PREVIEW_BYTES).into_bytes();
        let Answer::Result(p) = preview(&bytes, sha(&bytes)) else {
            panic!()
        };
        assert_eq!(p["previewBytes"], PREVIEW_BYTES);
        assert_eq!(p["truncated"], true);
        let odd = [b"a".as_slice(), "é".repeat(PREVIEW_BYTES).as_bytes()].concat();
        let Answer::Result(p) = preview(&odd, sha(&odd)) else {
            panic!()
        };
        assert_eq!(p["previewBytes"], PREVIEW_BYTES - 1);
    }

    #[test]
    fn a_reconfigured_generation_or_unknown_handle_is_not_answered() {
        let (_d, s, roots) = setup();
        let mut i = input(&roots, "manifest", "");
        i["generation"] = json!(2);
        assert_eq!(answer(&roots, s.path(), &i).outcome(), "changed");
        i["handle"] = json!(uuid::Uuid::new_v4().to_string());
        assert_eq!(answer(&roots, s.path(), &i).outcome(), "missing");
    }

    impl Answer {
        fn outcome(&self) -> &'static str {
            match self {
                Answer::Result(_) => "result",
                Answer::Fail(o, _) => o,
            }
        }
    }
}
