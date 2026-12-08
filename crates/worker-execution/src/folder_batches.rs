//! ADR-0226: stage, publish and reconcile a reviewed file batch on a registered root of this
//! (dedicated) installation. Every path is resolved one component at a time from the root's
//! descriptor without following links (ADR-0219), so nothing outside the root is read or changed.
//!
//! Staging reads the sources, keeps the proposed output bytes in this installation's own journal
//! (`<state>/folder-batches/<handle>/<batch>/`) and reports a manifest of digests only; the root is
//! not changed. Publication applies only the selected operations of the manifest it staged, each
//! after checking that its sources and destination are still at the reviewed revisions. Before a
//! change it records the intent and after it the completion, both durably, so a crash between
//! the change and its acknowledgement is recovered by comparing the journal with what is on disk
//! instead of applying anything twice. Reconciliation changes nothing: it reports what landed.
use crate::folder_roots::{CAPTURE_BYTES, Root, components, directory, openat, sha};
use crate::reviewed_ops::{self, SurvivorGuard};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    ffi::CString,
    fs,
    io::{Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::fs::DirBuilderExt,
    },
    path::{Path, PathBuf},
};

/// A merged output is at most this large.
pub const OUTPUT_BYTES: u64 = 4 * CAPTURE_BYTES;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Source {
    path: String,
    digest: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Output {
    digest: String,
    size_bytes: u64,
}

/// One operation as this installation staged it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Staged {
    operation_id: String,
    kind: String,
    sources: Vec<Source>,
    destination: Option<String>,
    destination_before: Option<String>,
    output: Option<Output>,
    check: String,
    reason: Option<String>,
    /// ADR-0219 addendum: the intake item an `import` places (its source is the pinned file).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    intake: Option<String>,
    /// A cross-root `copy` reads its source from this root (handle, generation).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    from: Option<(String, i32)>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StageRecord {
    batch_id: String,
    handle: String,
    generation: i32,
    manifest_digest: String,
    operations: Vec<Staged>,
}

/// How an attempt ends: a result to report, or a refusal (nothing was changed).
#[derive(Debug, PartialEq)]
pub enum Finish {
    Result(Value),
    Fail(String),
}

/// One per-path receipt, reported as soon as the step is durable in the journal.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub operation_id: String,
    pub status: &'static str,
    pub destination_after: Option<String>,
    pub reason: Option<String>,
}

fn refuse(reason: &str) -> Finish {
    Finish::Fail(reason.to_owned())
}

// ------------------------------------------------------------------ canonical digests

/// The canonical manifest text (identical to `public.file_batch_manifest_digest`).
fn manifest_digest(batch: &str, handle: &str, generation: i32, ops: &[Staged]) -> String {
    let mut t = format!("aicos file batch manifest v1\n{batch}\n{handle}\n{generation}\n");
    for o in ops {
        t += &format!("op {} {} {}\n", o.operation_id, o.kind, o.check);
        if let Some(item) = &o.intake {
            t += &format!("intake {item}\n");
        }
        if let Some((h, g)) = &o.from {
            t += &format!("from {h} {g}\n");
        }
        for s in &o.sources {
            t += &format!("src {} {}\n", s.digest.as_deref().unwrap_or("-"), s.path);
        }
        if let Some(d) = &o.destination {
            t += &format!(
                "dst {} {d}\n",
                o.destination_before.as_deref().unwrap_or("-")
            );
        }
        match &o.output {
            Some(out) => t += &format!("out {} {}\n", out.digest, out.size_bytes),
            None => t += "out - -\n",
        }
    }
    sha(t.as_bytes())
}

/// The digest binding one publication's exact selection and confirmations to the manifest.
pub fn selection_digest(
    batch: &str,
    manifest: &str,
    selection: &[(String, Option<String>)],
) -> String {
    let mut sorted: Vec<_> = selection.iter().collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    let mut t = format!("aicos file batch selection v1\n{batch}\n{manifest}\n");
    for (id, confirmation) in sorted {
        t += &format!("{id} {}\n", confirmation.as_deref().unwrap_or("-"));
    }
    sha(t.as_bytes())
}

// ------------------------------------------------------------------ containment helpers

enum Found {
    Absent,
    File(Vec<u8>),
}

fn cstr(name: &str) -> std::io::Result<CString> {
    CString::new(name).map_err(|_| std::io::Error::from_raw_os_error(libc::ENOENT))
}

fn why(e: &std::io::Error) -> &'static str {
    match e.raw_os_error() {
        Some(libc::ELOOP | libc::EMLINK) => "Symbolic links are not followed.",
        Some(libc::ENOTDIR) => "A part of the path is not a folder.",
        Some(libc::EACCES | libc::EPERM) => "The installation cannot open it.",
        Some(libc::EFBIG) => "Files over 16 MiB are not changed by a batch.",
        Some(libc::EISDIR) => "It is a folder, not a file.",
        _ => "The installation could not open it.",
    }
}

/// The parent directory of `rel` (which must exist), and the final name.
fn parent<'a>(root: &Root, rel: &'a str) -> std::io::Result<(OwnedFd, &'a str)> {
    let parts = components(rel)
        .filter(|p| !p.is_empty())
        .ok_or_else(|| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    let (name, dirs) = parts.split_last().unwrap_or((&"", &[]));
    Ok((directory(root, dirs)?, name))
}

/// The regular file at `name` in `dir`, or its absence. Links, folders and special files are
/// errors; files over the capture limit are `EFBIG`.
fn read_at(dir: &OwnedFd, name: &str) -> std::io::Result<Found> {
    let file = match openat(
        dir,
        name,
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
    ) {
        Ok(f) => fs::File::from(f),
        Err(e) if e.raw_os_error() == Some(libc::ENOENT) => return Ok(Found::Absent),
        Err(e) => return Err(e),
    };
    let meta = file.metadata()?;
    if meta.is_dir() {
        return Err(std::io::Error::from_raw_os_error(libc::EISDIR));
    }
    if !meta.file_type().is_file() {
        return Err(std::io::Error::from_raw_os_error(libc::EACCES));
    }
    if meta.len() > CAPTURE_BYTES {
        return Err(std::io::Error::from_raw_os_error(libc::EFBIG));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    (&file).take(CAPTURE_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > CAPTURE_BYTES {
        return Err(std::io::Error::from_raw_os_error(libc::EFBIG));
    }
    Ok(Found::File(bytes))
}

/// What is at `rel` now: a missing parent folder means absent.
fn read_path(root: &Root, rel: &str) -> std::io::Result<Found> {
    match parent(root, rel) {
        Ok((dir, name)) => read_at(&dir, name),
        Err(e) if e.raw_os_error() == Some(libc::ENOENT) => Ok(Found::Absent),
        Err(e) => Err(e),
    }
}

fn digest_now(root: &Root, rel: &str) -> std::io::Result<Option<String>> {
    Ok(match read_path(root, rel)? {
        Found::Absent => None,
        Found::File(b) => Some(sha(&b)),
    })
}

/// Another entry of the destination's folder whose name differs only by case.
fn case_twin(root: &Root, rel: &str) -> bool {
    let Some(parts) = components(rel).filter(|p| !p.is_empty()) else {
        return false;
    };
    let (name, dirs) = parts.split_last().unwrap_or((&"", &[]));
    let Ok(dir) = directory(root, dirs) else {
        return false;
    };
    list_twins(&dir, name)
}

/// Whether `dir` holds a name that differs from `name` only by case.
fn list_twins(dir: &OwnedFd, name: &str) -> bool {
    // SAFETY: dup gives fdopendir its own descriptor, which closedir releases.
    let stream = unsafe { libc::fdopendir(libc::dup(dir.as_raw_fd())) };
    if stream.is_null() {
        return false;
    }
    let mut twin = false;
    loop {
        // SAFETY: the stream is open until closedir below.
        let entry = unsafe { libc::readdir(stream) };
        if entry.is_null() {
            break;
        }
        // SAFETY: d_name is NUL-terminated within the entry.
        let n = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) };
        if let Ok(n) = n.to_str()
            && n != name
            && n.to_lowercase() == name.to_lowercase()
        {
            twin = true;
        }
    }
    // SAFETY: closes the stream and its descriptor.
    unsafe { libc::closedir(stream) };
    twin
}

/// The destination's parent folder, creating missing folders inside the root (never through a
/// link).
fn make_parent<'a>(root: &Root, rel: &'a str) -> std::io::Result<(OwnedFd, &'a str)> {
    let parts = components(rel)
        .filter(|p| !p.is_empty())
        .ok_or_else(|| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    let (name, dirs) = parts.split_last().unwrap_or((&"", &[]));
    let mut fd: OwnedFd = fs::File::open(&root.path)?.into();
    for part in dirs {
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW;
        fd = match openat(&fd, part, flags) {
            Ok(next) => next,
            Err(e) if e.raw_os_error() == Some(libc::ENOENT) => {
                let c = cstr(part)?;
                // SAFETY: valid descriptor and NUL-terminated name.
                if unsafe { libc::mkdirat(fd.as_raw_fd(), c.as_ptr(), 0o755) } != 0 {
                    let e = std::io::Error::last_os_error();
                    if e.raw_os_error() != Some(libc::EEXIST) {
                        return Err(e);
                    }
                }
                openat(&fd, part, flags)?
            }
            Err(e) => return Err(e),
        };
    }
    Ok((fd, name))
}

fn sync_dir(dir: &OwnedFd) -> std::io::Result<()> {
    // SAFETY: dup returns a new descriptor that the File owns and closes.
    let dup = unsafe { libc::dup(dir.as_raw_fd()) };
    if dup < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: dup is a fresh descriptor we own.
    unsafe { fs::File::from_raw_fd(dup) }.sync_all()
}

/// Writes `bytes` as `name` in `dir`: through a fresh temporary file, then linked in only if the
/// name is still absent (`replace == false`) or renamed over it (`replace == true`).
fn place(dir: &OwnedFd, name: &str, bytes: &[u8], replace: bool) -> std::io::Result<()> {
    let tmp = format!(".aicos-batch-{}.tmp", uuid::Uuid::new_v4().simple());
    let ctmp = cstr(&tmp)?;
    let cname = cstr(name)?;
    // SAFETY: valid descriptor and NUL-terminated name; the result is checked before use.
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            ctmp.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o644 as libc::c_uint,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: fd is a fresh descriptor we own.
    let mut file = unsafe { fs::File::from_raw_fd(fd) };
    let written = file.write_all(bytes).and_then(|()| file.sync_all());
    // SAFETY: valid descriptors and NUL-terminated names throughout.
    let linked = written.and_then(|()| {
        let r = if replace {
            unsafe {
                libc::renameat(
                    dir.as_raw_fd(),
                    ctmp.as_ptr(),
                    dir.as_raw_fd(),
                    cname.as_ptr(),
                )
            }
        } else {
            unsafe {
                libc::linkat(
                    dir.as_raw_fd(),
                    ctmp.as_ptr(),
                    dir.as_raw_fd(),
                    cname.as_ptr(),
                    0,
                )
            }
        };
        if r == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    });
    if !replace || linked.is_err() {
        // SAFETY: removes only our own temporary name.
        unsafe { libc::unlinkat(dir.as_raw_fd(), ctmp.as_ptr(), 0) };
    }
    linked?;
    sync_dir(dir)
}

fn remove(root: &Root, rel: &str) -> std::io::Result<()> {
    let (dir, name) = parent(root, rel)?;
    let c = cstr(name)?;
    // SAFETY: valid descriptor and name; unlinkat never follows a final link.
    if unsafe { libc::unlinkat(dir.as_raw_fd(), c.as_ptr(), 0) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    sync_dir(&dir)
}

// ------------------------------------------------------------------ journal

fn batch_dir(state: &Path, root: &Root, batch: &str) -> Option<PathBuf> {
    batch.parse::<uuid::Uuid>().ok().map(|u| {
        state
            .join("folder-batches")
            .join(&root.handle)
            .join(u.hyphenated().to_string())
    })
}

fn private_dir(dir: &Path) -> std::io::Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
}

/// Writes `bytes` to `path` atomically and durably (owner-only).
pub(crate) fn persist(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let dir = path.parent().unwrap_or(Path::new("."));
    private_dir(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path).map_err(|e| e.error)?;
    fs::File::open(dir)?.sync_all()
}

#[derive(Default, Serialize, Deserialize)]
struct Journal {
    /// operation id → "intent" (about to change the root) or "applied" (the change is on disk).
    steps: BTreeMap<String, String>,
}

impl Journal {
    fn load(dir: &Path) -> std::io::Result<Self> {
        match fs::read(dir.join("journal.json")) {
            Ok(b) => {
                serde_json::from_slice(&b).map_err(|_| std::io::Error::from_raw_os_error(libc::EIO))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e),
        }
    }
    fn mark(&mut self, dir: &Path, op: &str, step: Option<&str>) -> std::io::Result<()> {
        match step {
            Some(s) => self.steps.insert(op.to_owned(), s.to_owned()),
            None => self.steps.remove(op),
        };
        persist(
            &dir.join("journal.json"),
            &serde_json::to_vec(self).unwrap_or_default(),
        )
    }
}

// ------------------------------------------------------------------ stage

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Proposed {
    operation_id: String,
    kind: String,
    sources: Vec<String>,
    destination: Option<String>,
    #[serde(default)]
    intake_item_id: Option<String>,
    #[serde(default)]
    intake_digest: Option<String>,
    #[serde(default)]
    source_handle: Option<String>,
    #[serde(default)]
    source_generation: Option<i32>,
}

/// The root a staged operation reads its sources from: its own, another root of this
/// installation for a cross-root copy (only at the reviewed generation), none for an import.
fn source_root<'a>(roots: &'a [Root], root: &'a Root, op: &Staged) -> Option<&'a Root> {
    if op.kind == "import" {
        return None;
    }
    match &op.from {
        None => Some(root),
        Some((h, g)) => roots.iter().find(|r| &r.handle == h && r.generation == *g),
    }
}

fn root_for<'a>(roots: &'a [Root], input: &Value) -> Result<&'a Root, Finish> {
    let handle = input["handle"].as_str();
    let root = roots
        .iter()
        .find(|r| Some(r.handle.as_str()) == handle)
        .ok_or_else(|| refuse("This installation no longer serves that folder."))?;
    if !root.write {
        return Err(refuse(
            "This folder is read-only on this installation; write-back is not configured for it.",
        ));
    }
    if input["generation"].as_i64() != Some(root.generation.into()) {
        return Err(refuse(
            "The folder was reconfigured; stage the batch again.",
        ));
    }
    Ok(root)
}

fn base(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Stage a proposed batch: read every source, find each destination's revision or absence, keep
/// the proposed output bytes in the journal and return the manifest. The root is not changed.
pub fn stage(roots: &[Root], state: &Path, input: &Value) -> Finish {
    let root = match root_for(roots, input) {
        Ok(r) => r,
        Err(f) => return f,
    };
    let batch = input["batchId"].as_str().unwrap_or("");
    let Some(dir) = batch_dir(state, root, batch) else {
        return refuse("The batch id is malformed.");
    };
    let Ok(proposed) = serde_json::from_value::<Vec<Proposed>>(input["operations"].clone()) else {
        return refuse("The batch does not describe its operations.");
    };
    let guard = match survivor_guard(input) {
        Ok(g) => g,
        Err(f) => return f,
    };
    if guard.is_some() && proposed.iter().any(|p| p.kind != "delete") {
        return refuse("A duplicate cleanup removes files only; nothing was staged.");
    }
    // Every name the batch touches, folded to lower case, with how often it is used.
    let mut destinations: HashMap<String, usize> = HashMap::new();
    let mut sources: HashMap<String, usize> = HashMap::new();
    for p in &proposed {
        if let Some(d) = &p.destination {
            *destinations.entry(d.to_lowercase()).or_default() += 1;
        }
        if p.kind != "import" && p.source_handle.is_none() {
            for s in &p.sources {
                *sources.entry(s.to_lowercase()).or_default() += 1;
            }
        }
    }
    let mut staged = Vec::new();
    let mut outputs: Vec<(String, Vec<u8>)> = Vec::new();
    for p in proposed {
        let mut check: Option<(&str, String)> = None;
        let flag = |c: &'static str, reason: &str, check: &mut Option<(&str, String)>| {
            let rank = |c: &str| {
                ["refused", "source_missing", "unsupported", "collision"]
                    .iter()
                    .position(|x| *x == c)
                    .unwrap_or(9)
            };
            if check.as_ref().is_none_or(|(old, _)| rank(c) < rank(old)) {
                *check = Some((c, reason.to_owned()));
            }
        };
        let shape_ok = match p.kind.as_str() {
            "move" => p.sources.len() == 1 && p.destination.is_some(),
            "merge" => (1..=20).contains(&p.sources.len()) && p.destination.is_some(),
            "delete" => p.sources.len() == 1 && p.destination.is_none(),
            "copy" => p.sources.len() == 1 && p.destination.is_some() && p.intake_item_id.is_none(),
            "import" => {
                p.sources.len() == 1
                    && p.destination.is_some()
                    && p.intake_item_id.is_some()
                    && p.intake_digest.is_some()
                    && p.source_handle.is_none()
            }
            _ => false,
        };
        let from = match (&p.source_handle, p.source_generation) {
            (Some(h), Some(g)) if p.kind == "copy" => Some((h.clone(), g)),
            (None, None) => None,
            _ => {
                flag(
                    "refused",
                    "This installation does not apply that operation.",
                    &mut check,
                );
                None
            }
        };
        // A cross-root copy reads another root of this installation, as it was reviewed.
        let src_root = match &from {
            None => root,
            Some((h, g)) => match roots.iter().find(|r| &r.handle == h) {
                Some(r) if r.generation == *g => r,
                Some(_) => {
                    flag(
                        "refused",
                        "The source folder was reconfigured; stage the copy again.",
                        &mut check,
                    );
                    root
                }
                None => {
                    flag(
                        "refused",
                        "This installation no longer serves the source folder.",
                        &mut check,
                    );
                    root
                }
            },
        };
        if !shape_ok {
            flag(
                "refused",
                "This installation does not apply that operation.",
                &mut check,
            );
        }
        let mut found = Vec::new();
        let mut bytes_in: Vec<Vec<u8>> = Vec::new();
        for s in &p.sources {
            let digest = if p.kind == "import" {
                // The source is the file the person sent, pinned on this installation.
                let pinned = p
                    .intake_item_id
                    .as_deref()
                    .zip(p.intake_digest.as_deref())
                    .and_then(|(item, d)| crate::folder_intake::read(state, &root.handle, item, d));
                match pinned {
                    Some(b) => {
                        let d = sha(&b);
                        bytes_in.push(b);
                        Some(d)
                    }
                    None => {
                        flag(
                            "source_missing",
                            "The sent file is no longer pinned on this installation.",
                            &mut check,
                        );
                        None
                    }
                }
            } else if components(s).is_none_or(|c| c.is_empty()) {
                flag(
                    "refused",
                    "A source is not a file inside the folder.",
                    &mut check,
                );
                None
            } else {
                match read_path(src_root, s) {
                    Ok(Found::File(b)) => {
                        let d = sha(&b);
                        bytes_in.push(b);
                        Some(d)
                    }
                    Ok(Found::Absent) => {
                        flag("source_missing", "A source no longer exists.", &mut check);
                        None
                    }
                    Err(e) if e.raw_os_error() == Some(libc::EFBIG) => {
                        flag("unsupported", why(&e), &mut check);
                        None
                    }
                    Err(e) => {
                        flag("refused", why(&e), &mut check);
                        None
                    }
                }
            };
            if sources.get(&s.to_lowercase()).copied().unwrap_or(0) > 1
                && matches!(p.kind.as_str(), "move" | "delete")
            {
                flag(
                    "collision",
                    "Another operation of this batch uses the same source.",
                    &mut check,
                );
            }
            found.push(Source {
                path: s.clone(),
                digest,
            });
        }
        let mut before = None;
        if let Some(d) = &p.destination {
            let key = d.to_lowercase();
            if components(d).is_none_or(|c| c.is_empty()) {
                flag(
                    "refused",
                    "The destination is not inside the folder.",
                    &mut check,
                );
            } else {
                match read_path(root, d) {
                    Ok(Found::Absent) => before = Some("absent".to_owned()),
                    Ok(Found::File(b)) => before = Some(sha(&b)),
                    Err(e) => flag("refused", why(&e), &mut check),
                }
                if destinations.get(&key).copied().unwrap_or(0) > 1 {
                    flag(
                        "collision",
                        "Another operation of this batch has the same destination.",
                        &mut check,
                    );
                } else if sources.contains_key(&key) {
                    flag(
                        "collision",
                        "The destination is also a source in this batch.",
                        &mut check,
                    );
                } else if case_twin(root, d) {
                    flag(
                        "collision",
                        "An existing name differs from the destination only by case.",
                        &mut check,
                    );
                }
            }
        }
        let mut output = None;
        if check.is_none() && p.kind != "delete" {
            let joined: Vec<u8> = bytes_in.concat();
            if joined.len() as u64 > OUTPUT_BYTES {
                flag(
                    "unsupported",
                    "The merged file would exceed 64 MiB.",
                    &mut check,
                );
            } else {
                let d = sha(&joined);
                output = Some(Output {
                    digest: d.clone(),
                    size_bytes: joined.len() as u64,
                });
                outputs.push((d, joined));
            }
        }
        // 10b: a removal of a duplicate must be an identical copy of a survivor that holds now.
        if let Some(g) = &guard
            && check.is_none()
            && let Some(s) = found.first()
        {
            if s.digest.as_deref() != Some(g.digest.as_str()) {
                flag(
                    "refused",
                    "Not an identical copy of the file to keep.",
                    &mut check,
                );
            } else if let Err((_, why)) = reviewed_ops::check_survivor(roots, g, root, &s.path) {
                flag("refused", &why, &mut check);
            }
        }
        let (check, reason) = match check {
            Some((c, r)) => (c.to_owned(), Some(r)),
            None if p.kind == "delete" => ("delete".to_owned(), None),
            None if before.as_deref() == Some("absent") => ("ready".to_owned(), None),
            None => ("overwrite".to_owned(), None),
        };
        let intake = if p.kind == "import" {
            p.intake_item_id
        } else {
            None
        };
        staged.push(Staged {
            intake,
            operation_id: p.operation_id,
            kind: p.kind,
            sources: found,
            destination: p.destination,
            destination_before: before,
            output,
            check,
            reason,
            from,
        });
    }
    let digest = manifest_digest(batch, &root.handle, root.generation, &staged);
    let record = StageRecord {
        batch_id: batch.to_owned(),
        handle: root.handle.clone(),
        generation: root.generation,
        manifest_digest: digest.clone(),
        operations: staged,
    };
    let kept = (|| -> std::io::Result<()> {
        for (d, bytes) in &outputs {
            let hex = d.trim_start_matches("sha256:");
            let path = dir.join("out").join(hex);
            if !path.exists() {
                persist(&path, bytes)?;
            }
        }
        // The guard is kept with the immutable staged manifest, before the manifest itself.
        if let Some(g) = &guard {
            reviewed_ops::keep_guard(&dir, g)?;
        }
        persist(
            &dir.join("stage.json"),
            &serde_json::to_vec(&record).unwrap_or_default(),
        )
    })();
    if kept.is_err() {
        return refuse("The installation could not keep the staged batch in its journal.");
    }
    Finish::Result(json!({
        "manifestDigest": digest,
        "operations": record.operations.iter().map(|o| json!({
            "operationId": o.operation_id,
            "sourceDigests": o.sources.iter().map(|s| s.digest.clone()).collect::<Vec<_>>(),
            "destinationBefore": o.destination_before,
            "output": o.output.as_ref().map(|x| json!({"digest": x.digest, "sizeBytes": x.size_bytes})),
            "check": o.check,
            "reason": o.reason,
        })).collect::<Vec<_>>(),
    }))
}

// ------------------------------------------------------------------ publish and reconcile

/// What a step reports back; `false` means stop before the next change.
pub type Report<'a> = &'a mut dyn FnMut(&Receipt) -> bool;

/// A simulated process death between a change on disk and its journal record (tests only).
#[derive(Debug)]
pub struct Crash;

fn load(state: &Path, root: &Root, input: &Value) -> Result<(PathBuf, StageRecord), Finish> {
    let batch = input["batchId"].as_str().unwrap_or("");
    let dir = batch_dir(state, root, batch).ok_or_else(|| refuse("The batch id is malformed."))?;
    let record: StageRecord = fs::read(dir.join("stage.json"))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or_else(|| refuse("This installation has no staged copy of the batch."))?;
    if Some(record.manifest_digest.as_str()) != input["manifestDigest"].as_str()
        || record.batch_id != batch
        || record.generation != root.generation
    {
        return Err(refuse(
            "The reviewed manifest is not the one this installation staged; nothing was changed.",
        ));
    }
    Ok((dir, record))
}

/// The survivor guard an instruction carries (10b), if any.
fn survivor_guard(input: &Value) -> Result<Option<SurvivorGuard>, Finish> {
    match input.get("survivorGuard") {
        None | Some(Value::Null) => Ok(None),
        Some(v) => serde_json::from_value(v.clone())
            .map(Some)
            .map_err(|_| refuse("The copy to keep is not described completely.")),
    }
}

fn selection(input: &Value) -> Option<Vec<(String, Option<String>)>> {
    input["operations"]
        .as_array()?
        .iter()
        .map(|o| {
            Some((
                o["operationId"].as_str()?.to_owned(),
                o["confirmation"].as_str().map(str::to_owned),
            ))
        })
        .collect()
}

/// The digest an operation's destination should have after it landed (`None`: no destination).
fn after_ok(root: &Root, op: &Staged) -> bool {
    let dest_ok = match (&op.destination, &op.output) {
        (Some(d), Some(out)) => digest_now(root, d).ok().flatten().as_deref() == Some(&out.digest),
        (None, None) => true,
        _ => false,
    };
    let sources_ok = match op.kind.as_str() {
        "move" | "delete" => op
            .sources
            .iter()
            .all(|s| matches!(read_path(root, &s.path), Ok(Found::Absent))),
        _ => true,
    };
    dest_ok && sources_ok
}

/// Whether the sources and destination are still at the revisions the manifest reviewed:
/// `Err(status)` names which side changed.
fn before_ok(roots: &[Root], root: &Root, op: &Staged) -> Result<(), (&'static str, String)> {
    // An import's source is its pin, checked against the staged output when it is placed.
    let src = source_root(roots, root, op);
    if src.is_none() && op.kind != "import" {
        return Err((
            "refused",
            "The source folder is no longer served at the reviewed revision.".into(),
        ));
    }
    for s in src.map_or(&[][..], |_| &op.sources[..]) {
        match digest_now(src.unwrap_or(root), &s.path) {
            Ok(d) if d == s.digest => {}
            Ok(_) => {
                return Err((
                    "changed_source",
                    format!("{} changed after the batch was staged.", base(&s.path)),
                ));
            }
            Err(e) => return Err(("refused", why(&e).to_owned())),
        }
    }
    if let Some(d) = &op.destination {
        let now = match digest_now(root, d) {
            Ok(Some(x)) => x,
            Ok(None) => "absent".to_owned(),
            Err(e) => return Err(("refused", why(&e).to_owned())),
        };
        if Some(now.as_str()) != op.destination_before.as_deref() {
            return Err((
                "changed_destination",
                format!("{} changed after the batch was staged.", base(d)),
            ));
        }
    }
    Ok(())
}

fn receipt(op: &Staged, status: &'static str, reason: Option<String>, root: &Root) -> Receipt {
    let destination_after = op.destination.as_ref().map(|d| match digest_now(root, d) {
        Ok(Some(x)) => x,
        _ => "absent".to_owned(),
    });
    Receipt {
        operation_id: op.operation_id.clone(),
        status,
        destination_after,
        reason,
    }
}

/// Apply one operation's change: the staged output to its destination, then remove what a move
/// or delete takes away. Returns a reason when the destination appeared in the meantime.
fn mutate(root: &Root, dir: &Path, op: &Staged) -> std::io::Result<()> {
    if let (Some(d), Some(out)) = (&op.destination, &op.output) {
        let hex = out.digest.trim_start_matches("sha256:");
        let bytes = fs::read(dir.join("out").join(hex))?;
        if sha(&bytes) != out.digest {
            return Err(std::io::Error::from_raw_os_error(libc::EIO));
        }
        let (parent, name) = make_parent(root, d)?;
        place(
            &parent,
            name,
            &bytes,
            op.destination_before.as_deref() != Some("absent"),
        )?;
    }
    if matches!(op.kind.as_str(), "move" | "delete") {
        for s in &op.sources {
            remove(root, &s.path)?;
        }
    }
    Ok(())
}

/// Publish the selected operations of the staged manifest. `crash` is a test hook called between
/// a change and its journal record.
pub fn publish(roots: &[Root], state: &Path, input: &Value, report: Report) -> Finish {
    match publish_with(roots, state, input, report, &mut |_| Ok(())) {
        Ok(f) => f,
        Err(Crash) => Finish::Fail("crashed".into()),
    }
}

pub fn publish_with(
    roots: &[Root],
    state: &Path,
    input: &Value,
    report: Report,
    crash: &mut dyn FnMut(&str) -> Result<(), Crash>,
) -> Result<Finish, Crash> {
    let root = match root_for(roots, input) {
        Ok(r) => r,
        Err(f) => return Ok(f),
    };
    let (dir, record) = match load(state, root, input) {
        Ok(x) => x,
        Err(f) => return Ok(f),
    };
    let Some(selected) = selection(input) else {
        return Ok(refuse("The publication does not name its operations."));
    };
    // 10b: a guarded batch publishes only with the guard it staged, and an unguarded one never
    // with a guard; either mismatch (including a missing kept guard) changes nothing.
    let guard = match (survivor_guard(input), reviewed_ops::kept_guard(&dir)) {
        (Err(f), _) => return Ok(f),
        (Ok(None), None) => None,
        (Ok(Some(g)), Some(kept)) if g == kept => Some(g),
        _ => {
            return Ok(refuse(
                "The copy to keep is not the one this installation staged; nothing was changed.",
            ));
        }
    };
    let expected = match &guard {
        None => selection_digest(&record.batch_id, &record.manifest_digest, &selected),
        Some(g) => reviewed_ops::guarded_selection_digest(
            &record.batch_id,
            &record.manifest_digest,
            g,
            &selected,
        ),
    };
    if input["selectionDigest"].as_str() != Some(&expected) {
        return Ok(refuse(
            "The selection does not match its digest; nothing was changed.",
        ));
    }
    // Every selected operation must be publishable and, when destructive, confirmed by name,
    // before anything changes.
    let mut ops = Vec::new();
    for (id, confirmation) in &selected {
        let Some(op) = record.operations.iter().find(|o| &o.operation_id == id) else {
            return Ok(refuse(
                "The selection names an operation this batch does not have.",
            ));
        };
        let named = match op.check.as_str() {
            "ready" => None,
            "overwrite" => op.destination.as_deref().map(base),
            "delete" => op.sources.first().map(|s| base(&s.path)),
            _ => {
                return Ok(refuse(
                    "The selection includes an operation that cannot be published.",
                ));
            }
        };
        if named.is_some() && confirmation.as_deref() != named {
            return Ok(refuse(
                "An overwrite or delete is not confirmed by its exact name; nothing was changed.",
            ));
        }
        ops.push(op);
    }
    // Apply in manifest order.
    ops.sort_by_key(|op| {
        record
            .operations
            .iter()
            .position(|o| o.operation_id == op.operation_id)
    });
    let Ok(mut journal) = Journal::load(&dir) else {
        return Ok(refuse(
            "The installation's journal of this batch is unreadable.",
        ));
    };
    for op in ops {
        let id = op.operation_id.as_str();
        let r = match journal.steps.get(id).map(String::as_str) {
            Some("applied") if after_ok(root, op) => receipt(op, "applied", None, root),
            Some("applied") => receipt(
                op,
                "needs_inspection",
                Some("The change landed earlier, but the files changed since.".into()),
                root,
            ),
            step => {
                let recovered = step == Some("intent") && after_ok(root, op);
                if recovered {
                    if journal.mark(&dir, id, Some("applied")).is_err() {
                        return Ok(refuse("The installation could not update its journal."));
                    }
                    receipt(op, "applied", None, root)
                } else {
                    let checked = before_ok(roots, root, op).and_then(|()| match &guard {
                        // The survivor is rechecked immediately before every removal.
                        Some(g) => op.sources.first().map_or(Ok(()), |s| {
                            reviewed_ops::check_survivor(roots, g, root, &s.path)
                        }),
                        None => Ok(()),
                    });
                    match checked {
                        // An interrupted change left the paths neither as reviewed nor as
                        // published: never apply over it.
                        Err((_, reason)) if step == Some("intent") => receipt(
                            op,
                            "needs_inspection",
                            Some(format!(
                                "An interrupted change left this path changed: {reason}"
                            )),
                            root,
                        ),
                        Err((status, reason)) => receipt(op, status, Some(reason), root),
                        Ok(()) => {
                            if journal.mark(&dir, id, Some("intent")).is_err() {
                                return Ok(refuse(
                                    "The installation could not update its journal.",
                                ));
                            }
                            match mutate(root, &dir, op) {
                                Ok(()) => {
                                    crash(id)?;
                                    if journal.mark(&dir, id, Some("applied")).is_err() {
                                        return Ok(refuse(
                                            "The installation could not record a completed change.",
                                        ));
                                    }
                                    receipt(op, "applied", None, root)
                                }
                                Err(e) if e.raw_os_error() == Some(libc::EEXIST) => {
                                    let _ = journal.mark(&dir, id, None);
                                    receipt(
                                        op,
                                        "changed_destination",
                                        Some(
                                            "The destination appeared after the batch was staged."
                                                .into(),
                                        ),
                                        root,
                                    )
                                }
                                Err(e) => {
                                    // Something may have changed: only reconciliation can say.
                                    receipt(op, "needs_inspection", Some(why(&e).to_owned()), root)
                                }
                            }
                        }
                    }
                }
            }
        };
        if !report(&r) {
            break;
        }
    }
    Ok(Finish::Result(json!({})))
}

/// Report, without changing the root, what each operation of an earlier publication left: its
/// change landed (applied), the paths are as reviewed (untouched), or neither (needs_inspection).
pub fn reconcile(roots: &[Root], state: &Path, input: &Value, report: Report) -> Finish {
    let root = match root_for(roots, input) {
        Ok(r) => r,
        Err(f) => return f,
    };
    let (dir, record) = match load(state, root, input) {
        Ok(x) => x,
        Err(f) => return f,
    };
    let Some(selected) = selection(input) else {
        return refuse("The reconciliation does not name its operations.");
    };
    let Ok(mut journal) = Journal::load(&dir) else {
        return refuse("The installation's journal of this batch is unreadable.");
    };
    for (id, _) in &selected {
        let Some(op) = record.operations.iter().find(|o| &o.operation_id == id) else {
            return refuse("The reconciliation names an operation this batch does not have.");
        };
        let step = journal.steps.get(id.as_str()).cloned();
        let r = if after_ok(root, op) && step.is_some() {
            if step.as_deref() == Some("intent") {
                let _ = journal.mark(&dir, id, Some("applied"));
            }
            receipt(op, "applied", None, root)
        } else if step.as_deref() != Some("applied") && before_ok(roots, root, op).is_ok() {
            if step.is_some() {
                let _ = journal.mark(&dir, id, None);
            }
            receipt(op, "untouched", None, root)
        } else {
            receipt(
                op,
                "needs_inspection",
                Some("The files are neither as reviewed nor as published; inspect them.".into()),
                root,
            )
        };
        if !report(&r) {
            break;
        }
    }
    Finish::Result(json!({}))
}

/// Answer one leased attempt.
pub fn answer(roots: &[Root], state: &Path, input: &Value, report: Report) -> Finish {
    match input["kind"].as_str() {
        Some("stage") => stage(roots, state, input),
        Some("publish") => publish(roots, state, input, report),
        Some("reconcile") => reconcile(roots, state, input, report),
        _ => refuse("This installation does not answer that kind of attempt."),
    }
}

#[cfg(test)]
#[path = "folder_batches_tests.rs"]
mod tests;
