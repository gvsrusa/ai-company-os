//! Cowork 10c (ADR-0235): review and change the index of one granted Git worktree.
//!
//! *Inspect* finds the worktrees inside a granted root (the root itself or directories up to two
//! levels down whose top level, Git directory and common directory all lie inside the root),
//! reports HEAD (or unborn), the branch (or detached), an index checksum and every changed path
//! with its HEAD, index and working states and exact bounded diffs. Binary, oversized,
//! conflicted, submodule and link entries carry a reason instead of a diff.
//!
//! *Mutate* stages, unstages or discards exactly the reviewed paths of one worktree. It takes
//! that worktree's own `index.lock` (never a sibling's), rechecks HEAD, the index checksum and
//! every working byte under the lock, records its intent in the installation journal before any
//! effect, writes a staged or unstaged index through a private copy that replaces the index
//! atomically, and reports one receipt per path. A repeated instruction (lost acknowledgement or
//! restart) is reconciled against the journal and the disk; it never changes anything again.
//! Nothing commits, pushes, moves a ref or runs repository hooks, filters or fsmonitor.
use crate::folder_roots::{Root, components, directory, openat, sha};
use crate::reviewed_ops::{self, Outcome, PathReceipt, ReviewedPath};
use aicos_workspace::diff::line_diff;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    ffi::CString,
    fs,
    io::{Read, Write},
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

/// At most this many worktrees per root and changed entries per worktree.
pub const WORKTREES: usize = 20;
pub const ENTRIES: usize = 200;
/// Larger sides are reported without a diff (`truncated`).
const TEXT_BYTES: usize = 256 * 1024;
const DIFF_LINES: usize = 1000;
const DIFF_CHARS: usize = 500;
/// Diffs stop being attached once an inspection reaches this size.
const RESULT_BYTES: usize = 900 * 1024;

fn fail<T>(m: &str) -> Result<T, String> {
    Err(m.to_owned())
}

/// Runs Git in `dir` without global or system configuration, prompts, optional locks, hooks or
/// fsmonitor; `index` replaces the index file.
fn git(
    dir: &Path,
    index: Option<&Path>,
    args: &[&str],
    stdin: Option<&[u8]>,
) -> Result<Vec<u8>, String> {
    let mut c = Command::new("git");
    c.current_dir(dir)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LC_ALL", "C")
        .args([
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.quotePath=false",
        ])
        .args(args)
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(i) = index {
        c.env("GIT_INDEX_FILE", i);
    }
    let mut child = c
        .spawn()
        .map_err(|_| "Git is not available on this installation.".to_owned())?;
    if let (Some(bytes), Some(mut pipe)) = (stdin, child.stdin.take()) {
        pipe.write_all(bytes)
            .map_err(|_| "Git did not accept its input.".to_owned())?;
    }
    let out = child
        .wait_with_output()
        .map_err(|_| "Git did not finish.".to_owned())?;
    if !out.status.success() {
        return fail("A Git command failed in the worktree.");
    }
    Ok(out.stdout)
}

/// One worktree inside the root: its relative path, top level, Git directory and common
/// directory (all canonical, all inside the root).
#[derive(Debug, Clone)]
struct Tree {
    rel: String,
    top: PathBuf,
    git_dir: PathBuf,
    common: PathBuf,
}

fn within(base: &Path, p: &Path) -> Option<String> {
    let p = fs::canonicalize(p).ok()?;
    let rel = p.strip_prefix(base).ok()?;
    let parts: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_str().map(str::to_owned))
        .collect::<Option<_>>()?;
    Some(parts.join("/"))
}

fn tree(base: &Path, candidate: &Path) -> Option<Tree> {
    let out = git(
        candidate,
        None,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--git-dir",
            "--git-common-dir",
        ],
        None,
    )
    .ok()?;
    let text = String::from_utf8(out).ok()?;
    let lines: Vec<&str> = text.lines().collect();
    let [top, git_dir, common] = lines[..] else {
        return None;
    };
    let rel = within(base, Path::new(top))?;
    // The candidate is a worktree's own top level, not a directory inside another one.
    if fs::canonicalize(candidate).ok()? != fs::canonicalize(top).ok()? {
        return None;
    }
    within(base, Path::new(git_dir))?;
    within(base, Path::new(common))?;
    Some(Tree {
        rel,
        top: fs::canonicalize(top).ok()?,
        git_dir: fs::canonicalize(git_dir).ok()?,
        common: fs::canonicalize(common).ok()?,
    })
}

/// The worktrees of a root: the root itself and directories up to two levels down (not hidden,
/// not links) that hold a `.git` entry.
fn discover(root: &Root) -> Result<(PathBuf, Vec<Tree>), String> {
    let base =
        fs::canonicalize(&root.path).map_err(|_| "The folder is not available.".to_owned())?;
    let mut found = Vec::new();
    let mut level = vec![base.clone()];
    for depth in 0..3 {
        let mut next = Vec::new();
        for dir in &level {
            if fs::symlink_metadata(dir.join(".git")).is_ok()
                && let Some(t) = tree(&base, dir)
                && found.len() < WORKTREES
            {
                found.push(t);
            }
            if depth == 2 {
                continue;
            }
            let Ok(entries) = fs::read_dir(dir) else {
                continue;
            };
            let mut subs: Vec<PathBuf> = entries
                .flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
                .map(|e| e.path())
                .collect();
            subs.sort();
            next.extend(subs);
        }
        level = next;
    }
    Ok((base, found))
}

fn short(text: &str) -> String {
    text[7..39].to_owned()
}

/// The opaque identity of a worktree (or a repository: its common directory) in one root.
pub fn worktree_id(handle: &str, generation: i32, rel: &str) -> String {
    short(&sha(format!(
        "aicos git worktree v1\n{handle}\n{generation}\n{rel}\n"
    )
    .as_bytes()))
}

fn index_checksum(t: &Tree) -> String {
    match fs::read(t.git_dir.join("index")) {
        Ok(bytes) => sha(&bytes),
        Err(_) => "absent".into(),
    }
}

fn head_oid(t: &Tree) -> String {
    git(
        &t.top,
        None,
        &["rev-parse", "--verify", "-q", "HEAD^{commit}"],
        None,
    )
    .ok()
    .and_then(|o| String::from_utf8(o).ok())
    .map(|s| s.trim().to_owned())
    .filter(|s| s.len() == 40)
    .unwrap_or_else(|| "unborn".into())
}

/// `absent`, or a mode-qualified blob; `Err` names an entry kind that cannot be reviewed.
fn state(mode: &str, oid: &str) -> Result<String, &'static str> {
    match mode {
        "000000" => Ok("absent".into()),
        "160000" => Err("submodule"),
        "120000" => Err("symlink"),
        "100644" | "100755" if oid.len() == 40 => Ok(format!("{mode} sha1:{oid}")),
        _ => Err("unsupported"),
    }
}

fn blob_of(state: &str) -> Option<(&str, &str)> {
    let (mode, rest) = state.split_once(' ')?;
    Some((mode, rest.strip_prefix("sha1:")?))
}

fn blob(t: &Tree, state: &str) -> Result<Vec<u8>, String> {
    match blob_of(state) {
        None => Ok(Vec::new()),
        Some((_, oid)) => git(&t.top, None, &["cat-file", "blob", oid], None),
    }
}

/// The path of a worktree entry relative to the root.
fn rooted(t: &Tree, path: &str) -> String {
    if t.rel.is_empty() {
        path.to_owned()
    } else {
        format!("{}/{path}", t.rel)
    }
}

fn cstr(name: &str) -> Result<CString, String> {
    CString::new(name).map_err(|_| "A path holds a NUL byte.".to_owned())
}

/// The working file at a root-relative path, without following links: `Ok(None)` when absent.
fn read_working(root: &Root, rel: &str) -> Result<Option<(Vec<u8>, bool)>, &'static str> {
    let parts = components(rel).ok_or("unsupported")?;
    let (name, parents) = parts.split_last().ok_or("unsupported")?;
    let dir = match directory(root, parents) {
        Ok(d) => d,
        Err(e) if e.raw_os_error() == Some(libc::ENOENT) => return Ok(None),
        Err(_) => return Err("symlink"),
    };
    let fd = match openat(
        &dir,
        name,
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
    ) {
        Ok(f) => f,
        Err(e) if e.raw_os_error() == Some(libc::ENOENT) => return Ok(None),
        Err(e) if e.raw_os_error() == Some(libc::ELOOP) => return Err("symlink"),
        Err(_) => return Err("unreadable"),
    };
    let mut file = fs::File::from(fd);
    let meta = file.metadata().map_err(|_| "unreadable")?;
    if !meta.is_file() {
        return Err("unsupported");
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|_| "unreadable")?;
    Ok(Some((bytes, meta.mode() & 0o111 != 0)))
}

/// An exact bounded line diff, or why there is none.
fn exact_diff(a: &[u8], b: &[u8]) -> Result<Value, &'static str> {
    if a.len() > TEXT_BYTES || b.len() > TEXT_BYTES {
        return Err("truncated");
    }
    let (Ok(a), Ok(b)) = (std::str::from_utf8(a), std::str::from_utf8(b)) else {
        return Err("binary");
    };
    if a.contains('\0') || b.contains('\0') {
        return Err("binary");
    }
    let d = line_diff(a, b, DIFF_LINES, DIFF_CHARS, 1_000_000, 3);
    let clipped = d["hunks"].as_array().into_iter().flatten().any(|h| {
        h["lines"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|l| l["clipped"] == json!(true))
    });
    if d["truncated"] == json!(true) || clipped {
        return Err("truncated");
    }
    Ok(d)
}

fn letter(c: char, allowed: &str) -> Value {
    if c != '.' && allowed.contains(c) {
        json!(c.to_string())
    } else {
        Value::Null
    }
}

/// One worktree's state: HEAD, branch, index checksum and changed entries.
fn describe(root: &Root, t: &Tree, budget: &mut usize) -> Result<Value, String> {
    let out = git(
        &t.top,
        None,
        &[
            "status",
            "--porcelain=v2",
            "-z",
            "--branch",
            "--untracked-files=all",
            "--no-renames",
            "--ignore-submodules=none",
        ],
        None,
    )?;
    let text = String::from_utf8(out).map_err(|_| "A path is not UTF-8.".to_owned())?;
    let (mut oid, mut branch) = (None, None);
    let mut entries = Vec::new();
    let mut truncated = false;
    for rec in text.split('\0').filter(|r| !r.is_empty()) {
        if let Some(v) = rec.strip_prefix("# branch.oid ") {
            oid = (v != "(initial)").then(|| v.to_owned());
            continue;
        }
        if let Some(v) = rec.strip_prefix("# branch.head ") {
            branch = (v != "(detached)").then(|| v.to_owned());
            continue;
        }
        if rec.starts_with('#') {
            continue;
        }
        if entries.len() >= ENTRIES {
            truncated = true;
            break;
        }
        let (x, y, path, head, index, mw, mut why): (
            char,
            char,
            String,
            String,
            String,
            String,
            Option<&str>,
        );
        if let Some(p) = rec.strip_prefix("? ") {
            if p.ends_with('/') {
                continue; // a nested repository: its own worktree, if inside the bounds.
            }
            (x, y, path, head, index, mw, why) = (
                '.',
                '?',
                p.into(),
                "absent".into(),
                "absent".into(),
                "100644".into(),
                None,
            );
        } else if rec.starts_with("1 ") {
            let f: Vec<&str> = rec.splitn(9, ' ').collect();
            if f.len() != 9 {
                continue;
            }
            let mut xy = f[1].chars();
            x = xy.next().unwrap_or('.');
            y = xy.next().unwrap_or('.');
            path = f[8].into();
            mw = f[5].into();
            why = (!f[2].starts_with('N')).then_some("submodule");
            head = state(f[3], f[6]).unwrap_or_else(|e| {
                why = why.or(Some(e));
                "absent".into()
            });
            index = state(f[4], f[7]).unwrap_or_else(|e| {
                why = why.or(Some(e));
                "absent".into()
            });
        } else if rec.starts_with("u ") {
            let f: Vec<&str> = rec.splitn(11, ' ').collect();
            if f.len() != 11 {
                continue;
            }
            (x, y, path, head, index, mw, why) = (
                '.',
                '.',
                f[10].into(),
                "absent".into(),
                "absent".into(),
                "000000".into(),
                Some("conflicted"),
            );
        } else {
            continue;
        }
        if components(&path).is_none() {
            continue;
        }
        let working = if mw == "000000" || why == Some("conflicted") {
            Ok(None)
        } else {
            read_working(root, &rooted(t, &path))
        };
        let (wstate, wbytes) = match working {
            Ok(Some((b, _))) => (sha(&b), Some(b)),
            Ok(None) => ("absent".to_owned(), None),
            Err(e) => {
                why = why.or(Some(e));
                ("absent".to_owned(), None)
            }
        };
        let (mut staged_diff, mut unstaged_diff) = (Value::Null, Value::Null);
        if why.is_none() {
            if x != '.' {
                match exact_diff(&blob(t, &head)?, &blob(t, &index)?) {
                    Ok(d) => staged_diff = d,
                    Err(e) => why = Some(e),
                }
            }
            if y != '.' && why.is_none() {
                match exact_diff(&blob(t, &index)?, wbytes.as_deref().unwrap_or_default()) {
                    Ok(d) => unstaged_diff = d,
                    Err(e) => why = Some(e),
                }
            }
            let size = staged_diff.to_string().len() + unstaged_diff.to_string().len();
            if why.is_none() && size > *budget {
                (staged_diff, unstaged_diff, why) = (Value::Null, Value::Null, Some("truncated"));
            } else {
                *budget = budget.saturating_sub(size);
            }
        }
        entries.push(json!({
            "path": path,
            "staged": letter(x, "MADT"),
            "unstaged": letter(y, "MDT?"),
            "head": head,
            "index": index,
            "working": wstate,
            "stagedDiff": staged_diff,
            "unstagedDiff": unstaged_diff,
            "unsupported": why,
        }));
    }
    let base =
        fs::canonicalize(&root.path).map_err(|_| "The folder is not available.".to_owned())?;
    let common = within(&base, &t.common).unwrap_or_default();
    Ok(json!({
        "id": worktree_id(&root.handle, root.generation, &t.rel),
        "path": t.rel,
        "repositoryId": worktree_id(&root.handle, root.generation, &format!("{common}\ncommon")),
        "head": {"state": if oid.is_some() {"commit"} else {"unborn"}, "oid": oid, "branch": branch},
        "indexChecksum": index_checksum(t),
        "entries": entries,
        "truncated": truncated,
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct InspectInput {
    #[allow(dead_code)]
    attempt_id: String,
    #[allow(dead_code)]
    tenant_id: String,
    kind: String,
    handle: String,
    generation: i32,
}

fn served<'a>(roots: &'a [Root], handle: &str, generation: i32) -> Result<&'a Root, String> {
    roots
        .iter()
        .find(|r| r.handle == handle && r.generation == generation)
        .ok_or_else(|| {
            "The folder is not served by this installation at that generation.".to_owned()
        })
}

/// Inspect every worktree of one root: `{worktrees: [...]}`.
pub fn inspect(roots: &[Root], input: &Value) -> Result<Value, String> {
    let i: InspectInput =
        serde_json::from_value(input.clone()).map_err(|_| "Malformed inspection.".to_owned())?;
    if i.kind != "inspect" {
        return fail("Malformed inspection.");
    }
    let root = served(roots, &i.handle, i.generation)?;
    let (_, trees) = discover(root)?;
    let mut budget = RESULT_BYTES;
    let worktrees = trees
        .iter()
        .map(|t| describe(root, t, &mut budget))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(json!({ "worktrees": worktrees }))
}

// ------------------------------------------------------------------ mutation

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MutatePath {
    pub reference: String,
    pub path: String,
    pub head: String,
    pub index: String,
    pub working: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MutateInput {
    pub attempt_id: String,
    #[allow(dead_code)]
    pub tenant_id: String,
    pub kind: String,
    pub handle: String,
    pub generation: i32,
    pub installation_id: String,
    pub action: String,
    pub worktree_id: String,
    pub worktree: String,
    pub head: String,
    pub index_checksum: String,
    pub review_digest: String,
    pub paths: Vec<MutatePath>,
}

/// The reviewed before and after of one path for an action (ADR-0235): stage moves the index to
/// the working bytes, unstage moves it back to HEAD, discard moves the working file to the index.
pub fn reviewed_path(action: &str, p: &MutatePath) -> ReviewedPath {
    let (before, after) = match action {
        "stage" => (&p.index, &p.working),
        "unstage" => (&p.index, &p.head),
        _ => (&p.working, &p.index),
    };
    ReviewedPath {
        reference: p.reference.clone(),
        path: p.path.clone(),
        before: before.clone(),
        after: after.clone(),
    }
}

/// The reviewed-operation digest of a Git index change, as the platform computed it.
pub fn review_digest(i: &MutateInput) -> String {
    let paths: Vec<ReviewedPath> = i
        .paths
        .iter()
        .map(|p| reviewed_path(&i.action, p))
        .collect();
    reviewed_ops::reviewed_digest(
        &format!("git-index-{}", i.action),
        &i.installation_id,
        &i.handle,
        i.generation,
        &format!("{}:{}:{}", i.worktree_id, i.head, i.index_checksum),
        None,
        &paths,
    )
}

/// One path's plan: what to observe (index state for stage/unstage, working digest for discard),
/// its value before and after, and what to write.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    reference: String,
    path: String,
    before: String,
    after: String,
    /// Stage/unstage: the index entry `(mode, oid)` to write, or none to remove it.
    /// Discard: the index blob to restore, or none to remove the untracked file.
    write: Option<(String, String)>,
    refusal: Option<(String, String)>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Journal {
    phase: String,
    lock: Option<(u64, u64)>,
    plan: Vec<Plan>,
    result: Option<Value>,
}

fn save(dir: &Path, j: &Journal) -> Result<(), String> {
    crate::folder_batches::persist(
        &dir.join("journal.json"),
        &serde_json::to_vec(j).unwrap_or_default(),
    )
    .map_err(|_| "The installation could not write its journal.".to_owned())
}

fn receipt(
    p: &Plan,
    outcome: Outcome,
    status: &str,
    observed: Option<String>,
    reason: Option<&str>,
) -> PathReceipt {
    PathReceipt {
        reference: p.reference.clone(),
        outcome,
        status: status.into(),
        observed,
        reason: reason.map(str::to_owned),
    }
}

fn done_status(action: &str, p: &Plan) -> &'static str {
    match action {
        "stage" => "staged",
        "unstage" => "unstaged",
        _ if p.write.is_none() => "removed",
        _ => "restored",
    }
}

/// The index entry of one path in the worktree's index: its state, or `Err` when conflicted.
fn index_state(t: &Tree, path: &str) -> Result<String, String> {
    let spec = format!(":(literal){path}");
    let out = git(&t.top, None, &["ls-files", "-s", "-z", "--", &spec], None)?;
    let text = String::from_utf8(out).map_err(|_| "A path is not UTF-8.".to_owned())?;
    let recs: Vec<&str> = text
        .split('\0')
        .filter(|r| r.split_once('\t').is_some_and(|(_, p)| p == path))
        .collect();
    match recs[..] {
        [] => Ok("absent".into()),
        [r] => {
            let meta = r.split_once('\t').map(|(m, _)| m).unwrap_or_default();
            let f: Vec<&str> = meta.split(' ').collect();
            if f.len() != 3 || f[2] != "0" {
                return fail("conflicted");
            }
            state(f[0], f[1]).map_err(str::to_owned)
        }
        _ => fail("conflicted"),
    }
}

fn working_state(root: &Root, t: &Tree, path: &str) -> String {
    match read_working(root, &rooted(t, path)) {
        Ok(Some((b, _))) => sha(&b),
        Ok(None) => "absent".into(),
        Err(e) => format!("unreadable:{e}"),
    }
}

fn observe(action: &str, root: &Root, t: &Tree, p: &Plan) -> String {
    if action == "discard" {
        working_state(root, t, &p.path)
    } else {
        index_state(t, &p.path).unwrap_or_else(|e| e)
    }
}

/// Creates `index.lock` exclusively; `(dev, ino)` identifies it for reconciliation.
fn take_lock(t: &Tree) -> Result<(fs::File, (u64, u64)), String> {
    let file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(t.git_dir.join("index.lock"))
        .map_err(|_| "locked".to_owned())?;
    let m = file.metadata().map_err(|_| "locked".to_owned())?;
    Ok((file, (m.dev(), m.ino())))
}

fn lock_identity(t: &Tree) -> Option<(u64, u64)> {
    fs::symlink_metadata(t.git_dir.join("index.lock"))
        .ok()
        .map(|m| (m.dev(), m.ino()))
}

/// Writes `bytes` beside `name` in `dir` and renames it into place (never following links).
fn replace_at(
    dir: &OwnedFd,
    name: &str,
    bytes: &[u8],
    exec: bool,
    tag: &str,
) -> Result<(), String> {
    let tmp = format!(".aicos-{tag}.tmp");
    let c = cstr(&tmp)?;
    let mode = if exec { 0o755 } else { 0o644 };
    // SAFETY: valid descriptor and NUL-terminated name; the result is checked before use.
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            c.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            mode as libc::c_uint,
        )
    };
    if fd < 0 {
        return fail("The installation could not write the restored file.");
    }
    // SAFETY: fd is a fresh descriptor we own.
    let mut f = fs::File::from(unsafe { OwnedFd::from_raw_fd(fd) });
    let written = f.write_all(bytes).and_then(|_| f.sync_all());
    let to = cstr(name)?;
    // SAFETY: valid descriptors and NUL-terminated names.
    let renamed = written.is_ok()
        && unsafe { libc::renameat(dir.as_raw_fd(), c.as_ptr(), dir.as_raw_fd(), to.as_ptr()) }
            == 0;
    if !renamed {
        // SAFETY: as above.
        unsafe { libc::unlinkat(dir.as_raw_fd(), c.as_ptr(), 0) };
        return fail("The installation could not restore the file.");
    }
    Ok(())
}

fn parent(root: &Root, t: &Tree, path: &str) -> Result<(OwnedFd, String), String> {
    let full = rooted(t, path);
    let parts = components(&full).ok_or_else(|| "A path is not relative.".to_owned())?;
    let (name, parents) = parts
        .split_last()
        .ok_or_else(|| "A path is empty.".to_owned())?;
    let dir =
        directory(root, parents).map_err(|_| "Its folder is missing or a link.".to_owned())?;
    Ok((dir, (*name).to_owned()))
}

fn finish(
    dir: &Path,
    mut j: Journal,
    receipts: Vec<PathReceipt>,
    t: &Tree,
) -> Result<Value, String> {
    let result = json!({"receipts": receipts, "indexChecksum": index_checksum(t)});
    j.phase = "applied".into();
    j.result = Some(result.clone());
    save(dir, &j)?;
    Ok(result)
}

/// Apply (or reconcile) one reviewed Git index change: `{receipts, indexChecksum}`.
pub fn mutate(
    roots: &[Root],
    state_dir: &Path,
    installation: &str,
    input: &Value,
) -> Result<Value, String> {
    let i: MutateInput =
        serde_json::from_value(input.clone()).map_err(|_| "Malformed Git change.".to_owned())?;
    if i.kind != "mutate"
        || !matches!(i.action.as_str(), "stage" | "unstage" | "discard")
        || i.installation_id != installation
        || i.paths.is_empty()
        || i.paths
            .iter()
            .any(|p| components(&p.path).is_none_or(|c| c.is_empty()))
    {
        return fail("Malformed Git change.");
    }
    // The instruction is exactly what a person reviewed.
    if review_digest(&i) != i.review_digest {
        return fail("The Git change does not match its reviewed digest; nothing changed.");
    }
    let root = served(roots, &i.handle, i.generation)?;
    if !root.write {
        return fail("This folder does not accept changes on this installation.");
    }
    if components(&i.worktree).is_none() {
        return fail("Malformed Git change.");
    }
    let base =
        fs::canonicalize(&root.path).map_err(|_| "The folder is not available.".to_owned())?;
    let t = tree(&base, &base.join(&i.worktree))
        .filter(|t| {
            t.rel == i.worktree
                && worktree_id(&root.handle, root.generation, &t.rel) == i.worktree_id
        })
        .ok_or_else(|| "The reviewed worktree is no longer there.".to_owned())?;
    let dir = reviewed_ops::journal_dir(state_dir, "git-index", &i.attempt_id, &i.review_digest)
        .ok_or_else(|| "Malformed Git change.".to_owned())?;
    let action = i.action.as_str();

    // A repeated instruction: report what the journal and the disk show, change nothing.
    if let Ok(bytes) = fs::read(dir.join("journal.json")) {
        let j: Journal =
            serde_json::from_slice(&bytes).map_err(|_| "The journal is unreadable.".to_owned())?;
        if let Some(r) = &j.result {
            return Ok(r.clone());
        }
        return reconcile(&dir, j, action, root, &t);
    }

    let plan: Vec<Plan> = i
        .paths
        .iter()
        .map(|p| {
            let rp = reviewed_path(action, p);
            Plan {
                reference: p.reference.clone(),
                path: p.path.clone(),
                before: rp.before,
                after: rp.after,
                write: None,
                refusal: None,
            }
        })
        .collect();
    let mut j = Journal {
        phase: "intent".into(),
        lock: None,
        plan,
        result: None,
    };
    // The intent is durable before the lock exists, so a restart never repeats an effect.
    save(&dir, &j)?;
    let refuse_all = |j: Journal, status: &str, reason: &str| {
        let r = j
            .plan
            .iter()
            .map(|p| receipt(p, Outcome::Refused, status, None, Some(reason)))
            .collect();
        finish(&dir, j, r, &t)
    };
    let Ok((mut lock, id)) = take_lock(&t) else {
        return refuse_all(
            j,
            "locked",
            "The worktree's index is locked by another Git command; nothing changed.",
        );
    };
    j.lock = Some(id);
    save(&dir, &j)?;
    let release = |t: &Tree| {
        if lock_identity(t) == Some(id) {
            let _ = fs::remove_file(t.git_dir.join("index.lock"));
        }
    };
    // Under the lock: HEAD, the whole index and every working byte are as reviewed.
    if head_oid(&t) != i.head {
        release(&t);
        return refuse_all(
            j,
            "head_changed",
            "HEAD moved since the review; nothing changed.",
        );
    }
    if index_checksum(&t) != i.index_checksum {
        release(&t);
        return refuse_all(
            j,
            "index_changed",
            "The index changed since the review; nothing changed.",
        );
    }
    for (p, src) in j.plan.iter_mut().zip(&i.paths) {
        let full = rooted(&t, &p.path);
        let now = match read_working(root, &full) {
            Ok(Some((b, exec))) => Some((b, exec)),
            Ok(None) => None,
            Err(_) => {
                p.refusal = Some((
                    "changed".into(),
                    "The working file is now a link or unreadable.".into(),
                ));
                continue;
            }
        };
        let digest = now
            .as_ref()
            .map_or_else(|| "absent".to_owned(), |(b, _)| sha(b));
        if digest != src.working {
            p.refusal = Some((
                "changed".into(),
                "The working file changed since the review.".into(),
            ));
            continue;
        }
        match action {
            "stage" => {
                if let Some((bytes, exec)) = &now {
                    let oid = git(
                        &t.top,
                        None,
                        &["hash-object", "-w", "--no-filters", "--stdin"],
                        Some(bytes),
                    )?;
                    let oid = String::from_utf8_lossy(&oid).trim().to_owned();
                    let mode = if *exec { "100755" } else { "100644" };
                    p.after = format!("{mode} sha1:{oid}");
                    p.write = Some((mode.into(), oid));
                }
            }
            "unstage" => p.write = blob_of(&src.head).map(|(m, o)| (m.into(), o.into())),
            _ => {
                if let Some((mode, oid)) = blob_of(&src.index) {
                    let bytes = git(&t.top, None, &["cat-file", "blob", oid], None)?;
                    p.after = sha(&bytes);
                    p.write = Some((mode.into(), oid.into()));
                }
            }
        }
    }
    save(&dir, &j)?;
    let go: Vec<&Plan> = j.plan.iter().filter(|p| p.refusal.is_none()).collect();
    if !go.is_empty() {
        if action == "discard" {
            for (n, p) in go.iter().enumerate() {
                let (d, name) = parent(root, &t, &p.path)?;
                match &p.write {
                    Some((mode, oid)) => {
                        let bytes = git(&t.top, None, &["cat-file", "blob", oid], None)?;
                        replace_at(
                            &d,
                            &name,
                            &bytes,
                            mode == "100755",
                            &format!("{}-{n}", i.attempt_id),
                        )?;
                    }
                    None => {
                        let c = cstr(&name)?;
                        // SAFETY: valid descriptor and NUL-terminated name.
                        if unsafe { libc::unlinkat(d.as_raw_fd(), c.as_ptr(), 0) } != 0 {
                            release(&t);
                            return fail("The installation could not remove the untracked file.");
                        }
                    }
                }
            }
        } else {
            // Change a private copy of this worktree's index, then replace the index through the
            // lock we hold: the index is either entirely old or entirely new.
            let copy = t.git_dir.join(format!("aicos-index-{}", i.attempt_id));
            let index = t.git_dir.join("index");
            if index.exists() {
                fs::copy(&index, &copy).map_err(|_| "The index could not be copied.".to_owned())?;
            }
            let mut info = Vec::new();
            for p in &go {
                match &p.write {
                    Some((mode, oid)) => {
                        info.extend_from_slice(format!("{mode} {oid}\t{}", p.path).as_bytes())
                    }
                    None => info
                        .extend_from_slice(format!("0 {}\t{}", "0".repeat(40), p.path).as_bytes()),
                }
                info.push(0);
            }
            let applied = git(
                &t.top,
                Some(&copy),
                &["update-index", "-z", "--index-info"],
                Some(&info),
            )
            .and_then(|_| {
                fs::read(&copy).map_err(|_| "The changed index is unreadable.".to_owned())
            })
            .and_then(|bytes| {
                lock.write_all(&bytes)
                    .and_then(|_| lock.sync_all())
                    .and_then(|_| fs::rename(t.git_dir.join("index.lock"), &index))
                    .map_err(|_| "The index could not be replaced.".to_owned())
            });
            let _ = fs::remove_file(&copy);
            if let Err(e) = applied {
                release(&t);
                return Err(e);
            }
        }
    }
    // A no-op once the index was replaced through it; never another command's lock.
    release(&t);
    let receipts = j
        .plan
        .iter()
        .map(|p| match &p.refusal {
            Some((status, reason)) => receipt(
                p,
                Outcome::Refused,
                status,
                Some(observe(action, root, &t, p)),
                Some(reason),
            ),
            None => receipt(
                p,
                Outcome::Confirmed,
                done_status(action, p),
                Some(p.after.clone()),
                None,
            ),
        })
        .collect();
    finish(&dir, j, receipts, &t)
}

/// After a restart or lost acknowledgement: release a lock this attempt still holds, then read
/// each path. The reviewed after-state is confirmed, the before-state refused (untouched), and
/// anything else is left for a person.
fn reconcile(dir: &Path, j: Journal, action: &str, root: &Root, t: &Tree) -> Result<Value, String> {
    let ours = j.lock.is_some() && lock_identity(t) == j.lock;
    if ours {
        let _ = fs::remove_file(t.git_dir.join("index.lock"));
    }
    let foreign_lock = !ours && lock_identity(t).is_some();
    let receipts = j
        .plan
        .iter()
        .map(|p| {
            let now = observe(action, root, t, p);
            let seen = Some(now.clone())
                .filter(|s| s == "absent" || s.starts_with("sha256:") || s.contains(" sha1:"));
            if let Some((status, reason)) = &p.refusal {
                receipt(p, Outcome::Refused, status, seen, Some(reason))
            } else if foreign_lock {
                receipt(
                    p,
                    Outcome::Reconciliation,
                    "needs_inspection",
                    seen,
                    Some("The index is locked by another command; inspect the worktree."),
                )
            } else if now == p.after {
                receipt(p, Outcome::Confirmed, done_status(action, p), seen, None)
            } else if now == p.before {
                receipt(
                    p,
                    Outcome::Refused,
                    "untouched",
                    seen,
                    Some("The change was not applied before the interruption."),
                )
            } else {
                receipt(
                    p,
                    Outcome::Reconciliation,
                    "needs_inspection",
                    None,
                    Some("The path is in neither its reviewed nor its original state."),
                )
            }
        })
        .collect();
    finish(dir, j, receipts, t)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.test",
                "-c",
                "init.defaultBranch=main",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    }

    /// A root holding `main` and its linked worktree `side`, both at one commit of `a.txt`.
    fn world() -> (tempfile::TempDir, Root) {
        let tmp = tempfile::tempdir().unwrap();
        let main = tmp.path().join("main");
        fs::create_dir(&main).unwrap();
        run(&main, &["init", "-q"]);
        fs::write(main.join("a.txt"), "one\n").unwrap();
        run(&main, &["add", "a.txt"]);
        run(&main, &["commit", "-qm", "first"]);
        run(&main, &["worktree", "add", "-q", "../side"]);
        let root = Root {
            handle: "11111111-1111-4111-8111-111111111111".into(),
            label: "Code".into(),
            path: tmp.path().into(),
            generation: 1,
            write: true,
        };
        (tmp, root)
    }

    fn inspected(root: &Root) -> Value {
        inspect(
            std::slice::from_ref(root),
            &json!({"attemptId": "a", "tenantId": "t", "kind": "inspect", "handle": root.handle, "generation": 1}),
        )
        .unwrap()
    }

    fn worktree<'a>(v: &'a Value, path: &str) -> &'a Value {
        v["worktrees"]
            .as_array()
            .unwrap()
            .iter()
            .find(|w| w["path"] == json!(path))
            .unwrap()
    }

    fn instruction(root: &Root, w: &Value, action: &str, paths: &[&str], attempt: &str) -> Value {
        let entries = w["entries"].as_array().unwrap();
        let list: Vec<Value> = paths
            .iter()
            .enumerate()
            .map(|(n, p)| {
                let e = entries.iter().find(|e| e["path"] == json!(p)).unwrap();
                json!({"reference": format!("{:04}", n + 1), "path": p, "head": e["head"], "index": e["index"], "working": e["working"]})
            })
            .collect();
        let mut v = json!({
            "attemptId": attempt, "tenantId": "t", "kind": "mutate", "handle": root.handle,
            "generation": 1, "installationId": "inst", "action": action, "worktreeId": w["id"],
            "worktree": w["path"], "head": w["head"]["oid"].as_str().unwrap_or("unborn"),
            "indexChecksum": w["indexChecksum"], "reviewDigest": "", "paths": list,
        });
        let parsed: MutateInput = serde_json::from_value(v.clone()).unwrap();
        v["reviewDigest"] = json!(review_digest(&parsed));
        v
    }

    #[test]
    fn inspects_worktrees_and_stages_only_reviewed_paths_of_one() {
        let (tmp, root) = world();
        let main = tmp.path().join("main");
        let side = tmp.path().join("side");
        fs::write(main.join("a.txt"), "one\ntwo\n").unwrap();
        run(&main, &["add", "a.txt"]);
        fs::write(main.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        fs::write(main.join("new.txt"), "fresh\n").unwrap();
        fs::write(main.join("bin.dat"), b"\0\x01binary").unwrap();
        let v = inspected(&root);
        assert_eq!(v["worktrees"].as_array().unwrap().len(), 2);
        let w = worktree(&v, "main");
        assert_eq!(w["head"]["branch"], json!("main"));
        let a = w["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["path"] == json!("a.txt"))
            .unwrap();
        assert_eq!(
            (a["staged"].clone(), a["unstaged"].clone()),
            (json!("M"), json!("M"))
        );
        assert_eq!(a["stagedDiff"]["added"], json!(1));
        assert_eq!(a["unstagedDiff"]["added"], json!(1));
        let bin = w["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["path"] == json!("bin.dat"))
            .unwrap();
        assert_eq!(bin["unsupported"], json!("binary"));
        let side_index = fs::read(tmp.path().join("main/.git/worktrees/side/index")).unwrap();

        let state = tempfile::tempdir().unwrap();
        let attempt = "22222222-2222-4222-8222-222222222222";
        let ins = instruction(&root, w, "stage", &["a.txt", "new.txt"], attempt);
        let r = mutate(std::slice::from_ref(&root), state.path(), "inst", &ins).unwrap();
        let receipts = r["receipts"].as_array().unwrap();
        assert!(
            receipts.iter().all(|x| x["outcome"] == json!("confirmed")),
            "{r}"
        );
        assert_eq!(
            run(&main, &["diff", "--cached", "--name-only"]),
            "a.txt\nnew.txt\n"
        );
        assert_eq!(run(&main, &["diff", "--name-only"]), "");
        // The sibling worktree's index, files and every ref are untouched.
        assert_eq!(
            fs::read(tmp.path().join("main/.git/worktrees/side/index")).unwrap(),
            side_index
        );
        assert_eq!(fs::read_to_string(side.join("a.txt")).unwrap(), "one\n");
        assert_eq!(run(&main, &["rev-list", "--count", "HEAD"]), "1\n");
        // A repeated instruction reports the journal and changes nothing.
        assert_eq!(
            mutate(std::slice::from_ref(&root), state.path(), "inst", &ins).unwrap(),
            r
        );
        // A forged digest is refused before anything is read.
        let mut forged = ins.clone();
        forged["paths"][0]["working"] = json!("absent");
        assert!(mutate(std::slice::from_ref(&root), state.path(), "inst", &forged).is_err());

        // Unstage all, then discard the working change and remove the untracked file.
        let v = inspected(&root);
        let w = worktree(&v, "main");
        let ins = instruction(
            &root,
            w,
            "unstage",
            &["a.txt", "new.txt"],
            "33333333-3333-4333-8333-333333333333",
        );
        mutate(std::slice::from_ref(&root), state.path(), "inst", &ins).unwrap();
        assert_eq!(run(&main, &["diff", "--cached", "--name-only"]), "");
        let v = inspected(&root);
        let w = worktree(&v, "main");
        let ins = instruction(
            &root,
            w,
            "discard",
            &["a.txt", "new.txt"],
            "44444444-4444-4444-8444-444444444444",
        );
        let r = mutate(std::slice::from_ref(&root), state.path(), "inst", &ins).unwrap();
        assert_eq!(r["receipts"][0]["status"], json!("restored"));
        assert_eq!(r["receipts"][1]["status"], json!("removed"));
        assert_eq!(fs::read_to_string(main.join("a.txt")).unwrap(), "one\n");
        assert!(!main.join("new.txt").exists());
    }

    #[test]
    fn refuses_changes_unseen_by_the_review_and_respects_the_index_lock() {
        let (tmp, root) = world();
        let main = tmp.path().join("main");
        fs::write(main.join("a.txt"), "edited\n").unwrap();
        let v = inspected(&root);
        let w = worktree(&v, "main");
        let state = tempfile::tempdir().unwrap();
        // Same HEAD, new bytes: refused per path.
        let ins = instruction(
            &root,
            w,
            "stage",
            &["a.txt"],
            "55555555-5555-4555-8555-555555555555",
        );
        fs::write(main.join("a.txt"), "edited again\n").unwrap();
        let r = mutate(std::slice::from_ref(&root), state.path(), "inst", &ins).unwrap();
        assert_eq!(
            (
                r["receipts"][0]["outcome"].clone(),
                r["receipts"][0]["status"].clone()
            ),
            (json!("refused"), json!("changed"))
        );
        assert_eq!(run(&main, &["diff", "--cached", "--name-only"]), "");
        // Another Git command holds the lock: nothing changes, the lock stays.
        let v = inspected(&root);
        let w = worktree(&v, "main");
        fs::write(main.join(".git/index.lock"), "").unwrap();
        let ins = instruction(
            &root,
            w,
            "stage",
            &["a.txt"],
            "66666666-6666-4666-8666-666666666666",
        );
        let r = mutate(std::slice::from_ref(&root), state.path(), "inst", &ins).unwrap();
        assert_eq!(r["receipts"][0]["status"], json!("locked"));
        assert!(main.join(".git/index.lock").exists());
        fs::remove_file(main.join(".git/index.lock")).unwrap();
        // The index changed since review: all refused.
        fs::write(main.join("b.txt"), "b\n").unwrap();
        run(&main, &["add", "b.txt"]);
        let ins = instruction(
            &root,
            w,
            "stage",
            &["a.txt"],
            "77777777-7777-4777-8777-777777777777",
        );
        let r = mutate(std::slice::from_ref(&root), state.path(), "inst", &ins).unwrap();
        assert_eq!(r["receipts"][0]["status"], json!("index_changed"));
    }

    #[test]
    fn reconciles_an_interrupted_change_without_repeating_it() {
        let (tmp, root) = world();
        let main = tmp.path().join("main");
        fs::write(main.join("a.txt"), "edited\n").unwrap();
        let v = inspected(&root);
        let w = worktree(&v, "main");
        let state = tempfile::tempdir().unwrap();
        let attempt = "88888888-8888-4888-8888-888888888888";
        let ins = instruction(&root, w, "stage", &["a.txt"], attempt);
        // The worker died after recording intent and taking the lock, before any effect.
        let digest = ins["reviewDigest"].as_str().unwrap();
        let dir = reviewed_ops::journal_dir(state.path(), "git-index", attempt, digest).unwrap();
        fs::write(main.join(".git/index.lock"), "").unwrap();
        let m = fs::metadata(main.join(".git/index.lock")).unwrap();
        let e = w["entries"][0].clone();
        let plan = vec![Plan {
            reference: "0001".into(),
            path: "a.txt".into(),
            before: e["index"].as_str().unwrap().into(),
            after: "100644 sha1:0000000000000000000000000000000000000001".into(),
            write: Some((
                "100644".into(),
                "0000000000000000000000000000000000000001".into(),
            )),
            refusal: None,
        }];
        save(
            &dir,
            &Journal {
                phase: "intent".into(),
                lock: Some((m.dev(), m.ino())),
                plan,
                result: None,
            },
        )
        .unwrap();
        let r = mutate(std::slice::from_ref(&root), state.path(), "inst", &ins).unwrap();
        assert_eq!(
            (
                r["receipts"][0]["outcome"].clone(),
                r["receipts"][0]["status"].clone()
            ),
            (json!("refused"), json!("untouched"))
        );
        // Its own stale lock is released; nothing was staged.
        assert!(!main.join(".git/index.lock").exists());
        assert_eq!(run(&main, &["diff", "--cached", "--name-only"]), "");
    }
}
