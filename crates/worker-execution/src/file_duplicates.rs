//! Cowork 10b (ADR-0226 addendum): find identical files under this installation's granted roots.
//! A scan walks the named roots one component at a time without following links (ADR-0219),
//! hashes regular files within bounded entries, bytes and time, and reports relative paths,
//! sizes, SHA-256 digests and an opaque file identity (so hard-link aliases are recognisable)
//! for the files whose size and digest repeat. Nothing is changed and no host path or byte
//! leaves the machine; removal happens only through a guarded, reviewed file batch.
use crate::folder_roots::{Root, components, directory, openat, sha};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    ffi::{CStr, CString},
    fs,
    io::Read,
    os::fd::{AsRawFd, OwnedFd},
    os::unix::fs::MetadataExt,
    time::{Duration, Instant},
};

/// At most this many directory entries are visited per scan.
pub const ENTRIES: usize = 5000;
/// At most this many bytes are hashed per scan.
pub const BYTES: u64 = 1 << 30;
/// Files above this size are skipped (counted, never hashed).
pub const FILE_BYTES: u64 = 64 * 1024 * 1024;
/// A scan stops after this long and reports partial coverage.
pub const SECONDS: u64 = 30;
/// At most this many files are reported.
pub const RESULTS: usize = 2000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Wanted {
    handle: String,
    generation: i32,
}

#[derive(Debug, Clone)]
struct Found {
    handle: String,
    path: String,
    size: u64,
    identity: (u64, u64),
    digest: Option<String>,
}

/// The direct child names of a directory (no `.`/`..`, no control characters or backslashes).
fn names(dir: &OwnedFd) -> Vec<String> {
    let mut out = Vec::new();
    // SAFETY: dup gives fdopendir its own descriptor, which closedir releases.
    let stream = unsafe { libc::fdopendir(libc::dup(dir.as_raw_fd())) };
    if stream.is_null() {
        return out;
    }
    loop {
        // SAFETY: stream is open until closedir below.
        let entry = unsafe { libc::readdir(stream) };
        if entry.is_null() {
            break;
        }
        // SAFETY: d_name is NUL-terminated within the entry.
        let name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
        if let Ok(n) = name.to_str()
            && n != "."
            && n != ".."
            && !n.chars().any(|c| c.is_control() || c == '\\')
        {
            out.push(n.to_owned());
        }
    }
    // SAFETY: closes the stream and its dup'd descriptor.
    unsafe { libc::closedir(stream) };
    out.sort();
    out
}

fn stat(dir: &OwnedFd, name: &str) -> Option<libc::stat> {
    let c = CString::new(name).ok()?;
    // SAFETY: zeroed stat is a valid out-parameter for fstatat.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: valid descriptor, name and buffer; links are not followed.
    (unsafe {
        libc::fstatat(
            dir.as_raw_fd(),
            c.as_ptr(),
            &mut st,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } == 0)
        .then_some(st)
}

/// An opaque identity of a file: two names of one file (a hard link) share it.
fn file_id(dev: u64, ino: u64) -> String {
    sha(format!("aicos file identity v1\n{dev}\n{ino}\n").as_bytes())[7..39].to_owned()
}

struct Coverage {
    entries: usize,
    bytes: u64,
    skipped_large: usize,
    unreadable: usize,
    entry_limit: bool,
    byte_limit: bool,
    time_limit: bool,
}

/// Scan the requested roots; `Err` is a refusal (nothing was read) with a reason that names no
/// host path. `limit` bounds the wall time (the platform's lease is renewed meanwhile).
pub fn scan(roots: &[Root], input: &Value, limit: Duration) -> Result<Value, String> {
    let wanted: Vec<Wanted> = serde_json::from_value(input["roots"].clone())
        .map_err(|_| "The scan does not name its folders.".to_owned())?;
    if wanted.is_empty() || wanted.len() > 20 {
        return Err("A scan covers 1 to 20 folders.".into());
    }
    let mut chosen = Vec::new();
    for w in &wanted {
        let Some(root) = roots
            .iter()
            .find(|r| r.handle == w.handle && r.generation == w.generation)
        else {
            return Err("A folder of the scan is not served by this installation at the reviewed generation.".into());
        };
        chosen.push(root);
    }
    let started = Instant::now();
    let mut cov = Coverage {
        entries: 0,
        bytes: 0,
        skipped_large: 0,
        unreadable: 0,
        entry_limit: false,
        byte_limit: false,
        time_limit: false,
    };
    let mut found: Vec<Found> = Vec::new();
    // Walk every root breadth-first, links and special files never followed.
    'roots: for root in &chosen {
        let mut queue: Vec<String> = vec![String::new()];
        while let Some(rel) = queue.pop() {
            if started.elapsed() >= limit {
                cov.time_limit = true;
                break 'roots;
            }
            let Some(parts) = components(&rel) else {
                continue;
            };
            let Ok(dir) = directory(root, &parts) else {
                cov.unreadable += 1;
                continue;
            };
            let mut subdirs = Vec::new();
            for n in names(&dir) {
                if cov.entries >= ENTRIES {
                    cov.entry_limit = true;
                    break 'roots;
                }
                cov.entries += 1;
                let path = if rel.is_empty() {
                    n.clone()
                } else {
                    format!("{rel}/{n}")
                };
                if path.len() > 300 {
                    continue;
                }
                let Some(st) = stat(&dir, &n) else {
                    cov.unreadable += 1;
                    continue;
                };
                match st.st_mode & libc::S_IFMT {
                    libc::S_IFDIR => subdirs.push(path),
                    libc::S_IFREG if st.st_size > 0 => found.push(Found {
                        handle: root.handle.clone(),
                        path,
                        size: st.st_size as u64,
                        #[allow(clippy::unnecessary_cast)]
                        identity: (st.st_dev as u64, st.st_ino as u64),
                        digest: None,
                    }),
                    _ => {}
                }
            }
            // Depth-first in name order: pop from the end, so push reversed.
            subdirs.reverse();
            queue.extend(subdirs);
        }
    }
    // Sizes that repeat here are hashed first (smallest first); the rest after, so a copy on
    // another installation can still be matched by the platform within the bounds.
    let mut by_size: HashMap<u64, usize> = HashMap::new();
    for f in &found {
        *by_size.entry(f.size).or_default() += 1;
    }
    let mut order: Vec<usize> = (0..found.len()).collect();
    order.sort_by_key(|&i| {
        (
            by_size[&found[i].size] == 1,
            found[i].size,
            found[i].handle.clone(),
            found[i].path.clone(),
        )
    });
    for i in order {
        if started.elapsed() >= limit {
            cov.time_limit = true;
            break;
        }
        let f = &found[i];
        if f.size > FILE_BYTES {
            cov.skipped_large += 1;
            continue;
        }
        if cov.bytes + f.size > BYTES {
            cov.byte_limit = true;
            break;
        }
        let Some(root) = chosen.iter().find(|r| r.handle == f.handle) else {
            continue;
        };
        match hash(root, &f.path, f.size) {
            Some((digest, identity)) => {
                cov.bytes += f.size;
                found[i].digest = Some(digest);
                found[i].identity = identity;
            }
            None => cov.unreadable += 1,
        }
    }
    // Report every hashed file: those whose (size, digest) repeats here first (largest first),
    // then the rest, each in a stable order. The platform groups across installations.
    let mut groups: HashMap<(u64, String), usize> = HashMap::new();
    for f in &found {
        if let Some(d) = &f.digest {
            *groups.entry((f.size, d.clone())).or_default() += 1;
        }
    }
    let mut files: Vec<&Found> = found.iter().filter(|f| f.digest.is_some()).collect();
    let repeated = |f: &Found| {
        f.digest
            .as_ref()
            .is_some_and(|d| groups[&(f.size, d.clone())] > 1)
    };
    files.sort_by(|a, b| {
        repeated(b)
            .cmp(&repeated(a))
            .then_with(|| b.size.cmp(&a.size))
            .then_with(|| (&a.digest, &a.handle, &a.path).cmp(&(&b.digest, &b.handle, &b.path)))
    });
    let truncated = files.len() > RESULTS;
    files.truncate(RESULTS);
    Ok(json!({
        "files": files.iter().map(|f| json!({
            "rootHandle": f.handle,
            "path": f.path,
            "sizeBytes": f.size,
            "digest": f.digest,
            "fileId": file_id(f.identity.0, f.identity.1),
        })).collect::<Vec<_>>(),
        "coverage": {
            "entries": cov.entries,
            "hashedBytes": cov.bytes,
            "skippedLarge": cov.skipped_large,
            "unreadable": cov.unreadable,
            "entryLimit": cov.entry_limit,
            "byteLimit": cov.byte_limit,
            "timeLimit": cov.time_limit,
            "resultsTruncated": truncated,
        },
    }))
}

/// Hash one regular file, refusing links and a file that changed while it was read.
fn hash(root: &Root, rel: &str, size: u64) -> Option<(String, (u64, u64))> {
    let parts = components(rel)?;
    let (name, dirs) = parts.split_last()?;
    let dir = directory(root, dirs).ok()?;
    let file = fs::File::from(
        openat(
            &dir,
            name,
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
        )
        .ok()?,
    );
    let before = file.metadata().ok()?;
    if !before.file_type().is_file() || before.len() != size {
        return None;
    }
    let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buf = vec![0u8; 1 << 16];
    let mut total = 0u64;
    let mut reader = (&file).take(size + 1);
    loop {
        let n = reader.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        total += n as u64;
        ctx.update(&buf[..n]);
    }
    let after = file.metadata().ok()?;
    if total != size
        || after.len() != before.len()
        || after.mtime() != before.mtime()
        || after.mtime_nsec() != before.mtime_nsec()
    {
        return None;
    }
    Some((
        format!("sha256:{}", hex::encode(ctx.finish().as_ref())),
        (before.dev(), before.ino()),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn root(dir: &Path, handle: &str) -> Root {
        Root {
            handle: handle.into(),
            label: "r".into(),
            path: dir.to_path_buf(),
            generation: 1,
            write: true,
        }
    }
    const H1: &str = "11111111-1111-4111-8111-111111111111";
    const H2: &str = "22222222-2222-4222-8222-222222222222";

    #[test]
    fn identical_bytes_group_across_roots_and_names_never_do() {
        let one = tempfile::tempdir().unwrap();
        let two = tempfile::tempdir().unwrap();
        fs::create_dir(one.path().join("sub")).unwrap();
        fs::write(one.path().join("a.txt"), b"same bytes").unwrap();
        fs::write(one.path().join("sub/b.bin"), b"same bytes").unwrap();
        fs::write(two.path().join("a.txt"), b"diff bytes").unwrap(); // same name, same size
        fs::write(two.path().join("c.txt"), b"same bytes").unwrap();
        fs::write(two.path().join("empty"), b"").unwrap();
        fs::hard_link(one.path().join("a.txt"), one.path().join("alias.txt")).unwrap();
        std::os::unix::fs::symlink(one.path().join("a.txt"), two.path().join("link.txt")).unwrap();
        let roots = vec![root(one.path(), H1), root(two.path(), H2)];
        let input =
            json!({"roots": [{"handle": H1, "generation": 1}, {"handle": H2, "generation": 1}]});
        let out = scan(&roots, &input, Duration::from_secs(10)).unwrap();
        let files = out["files"].as_array().unwrap();
        let paths: Vec<String> = files
            .iter()
            .map(|f| {
                format!(
                    "{}:{}",
                    &f["rootHandle"].as_str().unwrap()[..1],
                    f["path"].as_str().unwrap()
                )
            })
            .collect();
        // Repeated copies first; the same-named file with other bytes is reported alone, never
        // grouped; empty files, links and folders are never reported.
        assert_eq!(
            paths,
            [
                "1:a.txt",
                "1:alias.txt",
                "1:sub/b.bin",
                "2:c.txt",
                "2:a.txt"
            ]
        );
        let digest = sha(b"same bytes");
        assert!(files[..4].iter().all(|f| f["digest"] == json!(digest)));
        assert_eq!(files[4]["digest"], json!(sha(b"diff bytes")));
        // A hard link shares the opaque identity; a separate copy does not.
        assert_eq!(files[0]["fileId"], files[1]["fileId"]);
        assert_ne!(files[0]["fileId"], files[2]["fileId"]);
        assert_eq!(out["coverage"]["entryLimit"], json!(false));
    }

    #[test]
    fn a_folder_this_installation_does_not_serve_refuses_the_scan() {
        let one = tempfile::tempdir().unwrap();
        let roots = vec![root(one.path(), H1)];
        let stale = json!({"roots": [{"handle": H1, "generation": 2}]});
        assert!(scan(&roots, &stale, Duration::from_secs(1)).is_err());
        assert!(scan(&roots, &json!({"roots": []}), Duration::from_secs(1)).is_err());
    }

    #[test]
    fn bounds_report_partial_coverage() {
        let one = tempfile::tempdir().unwrap();
        for i in 0..3 {
            fs::write(one.path().join(format!("{i}.txt")), b"x").unwrap();
        }
        let roots = vec![root(one.path(), H1)];
        let input = json!({"roots": [{"handle": H1, "generation": 1}]});
        let out = scan(&roots, &input, Duration::ZERO).unwrap();
        assert_eq!(out["coverage"]["timeLimit"], json!(true));
        assert_eq!(out["files"], json!([]));
    }
}
