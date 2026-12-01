//! Extract GitHub's gzip archives into an isolated working copy with the leading path removed.
//!
//! ADR-0204: intake is bounded. Before anything is written, an in-memory pass over the archive
//! enforces the compressed size, the expanded size (including padding after the tar end marker),
//! the entry count, path depth and length, and the size of each file, and refuses links and
//! special files. The unpacker then runs under the same wall-clock deadline and cancellation, and
//! the installed tree is walked again (no links, same limits) to produce the verified manifest
//! digest. Any refusal, timeout or cancellation removes the staging directory; the caller's
//! existing directory is replaced only after everything succeeded.
use flate2::read::MultiGzDecoder;
use std::{
    fs, io,
    io::{Read, Write},
    os::unix::fs::PermissionsExt,
    path::{Component, Path},
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use tar::Archive;

const LINKS: &str =
    "the repository archive contains symbolic or hard links, which the sandbox does not support";

/// Resource ceilings of one archive inspection or extraction.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Size of the gzip archive as downloaded.
    pub compressed_bytes: u64,
    /// Sum of the sizes of all files once expanded (sparse files at their real size).
    pub expanded_bytes: u64,
    /// Files and directories in the archive.
    pub entries: u64,
    /// Path components below the stripped repository prefix.
    pub path_depth: usize,
    /// Bytes of one path below the stripped repository prefix.
    pub path_bytes: usize,
    /// Size of one file.
    pub file_bytes: u64,
    /// Wall-clock time for inspection, unpacking and verification together.
    pub time: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            compressed_bytes: 256 << 20,
            expanded_bytes: 1 << 30,
            entries: 100_000,
            path_depth: 48,
            path_bytes: 1024,
            file_bytes: 128 << 20,
            time: Duration::from_secs(180),
        }
    }
}

/// Which ceiling an archive exceeded.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Limit {
    CompressedBytes,
    ExpandedBytes,
    Entries,
    PathDepth,
    PathBytes,
    FileBytes,
    Time,
}

#[derive(Debug)]
pub enum ArchiveError {
    Refused(&'static str),
    Exceeded(Limit, u64),
    /// The caller cancelled the extraction; nothing was installed.
    Interrupted,
    Io(io::Error),
}
impl From<io::Error> for ArchiveError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl ArchiveError {
    /// A stable, bounded code for this refusal.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Refused(_) => "archive_refused",
            Self::Exceeded(Limit::CompressedBytes, _) => "archive_too_large",
            Self::Exceeded(Limit::ExpandedBytes, _) => "archive_expands_too_large",
            Self::Exceeded(Limit::Entries, _) => "archive_too_many_entries",
            Self::Exceeded(Limit::PathDepth, _) => "archive_path_too_deep",
            Self::Exceeded(Limit::PathBytes, _) => "archive_path_too_long",
            Self::Exceeded(Limit::FileBytes, _) => "archive_file_too_large",
            Self::Exceeded(Limit::Time, _) => "archive_timed_out",
            Self::Interrupted => "archive_interrupted",
            Self::Io(_) => "archive_io_error",
        }
    }
    /// Whether this is a refusal of the archive itself (rather than a host I/O failure).
    pub fn is_refusal(&self) -> bool {
        !matches!(self, Self::Io(_))
    }
    pub fn message(&self) -> String {
        match self {
            Self::Refused(s) => (*s).to_owned(),
            Self::Exceeded(limit, max) => match limit {
                Limit::CompressedBytes => {
                    format!("the repository archive is larger than {max} bytes")
                }
                Limit::ExpandedBytes => {
                    format!("the repository archive expands to more than {max} bytes")
                }
                Limit::Entries => {
                    format!("the repository archive holds more than {max} files and directories")
                }
                Limit::PathDepth => format!(
                    "the repository archive contains a path more than {max} directories deep"
                ),
                Limit::PathBytes => {
                    format!("the repository archive contains a path longer than {max} bytes")
                }
                Limit::FileBytes => {
                    format!("the repository archive contains a file larger than {max} bytes")
                }
                Limit::Time => format!(
                    "the repository archive could not be inspected and extracted within {max} seconds"
                ),
            },
            Self::Interrupted => {
                "the repository archive extraction was interrupted; nothing was installed".into()
            }
            Self::Io(e) => e.to_string(),
        }
    }
}

/// What an archive holds: files, their total size and the digest over every installed path and
/// content digest (sorted as `tree_revision`), as verified after extraction.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Manifest {
    pub files: u64,
    pub bytes: u64,
    pub digest: String,
}

struct Budget<'a> {
    limits: &'a Limits,
    deadline: Instant,
    cancelled: &'a dyn Fn() -> bool,
}
impl Budget<'_> {
    fn check(&self) -> Result<(), ArchiveError> {
        if (self.cancelled)() {
            return Err(ArchiveError::Interrupted);
        }
        if Instant::now() >= self.deadline {
            return Err(ArchiveError::Exceeded(
                Limit::Time,
                self.limits.time.as_secs(),
            ));
        }
        Ok(())
    }
}

/// Counts decompressed bytes and stops a stream that exceeds its budget or its deadline.
struct Bounded<'a, R> {
    inner: R,
    read: u64,
    max: u64,
    budget: &'a Budget<'a>,
    exceeded: Option<ArchiveError>,
}
impl<R: Read> Read for Bounded<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if let Err(e) = self.budget.check() {
            self.exceeded = Some(e);
            return Err(io::Error::other("archive budget"));
        }
        let n = self.inner.read(buf)?;
        self.read += n as u64;
        if self.read > self.max {
            self.exceeded = Some(ArchiveError::Exceeded(
                Limit::ExpandedBytes,
                self.budget.limits.expanded_bytes,
            ));
            return Err(io::Error::other("archive budget"));
        }
        Ok(n)
    }
}

fn stripped(path: &Path) -> Result<&Path, ArchiveError> {
    if path
        .components()
        .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
    {
        return Err(ArchiveError::Refused(
            "the repository archive contains a path outside the workspace",
        ));
    }
    let mut parts = path.components();
    parts.next();
    Ok(parts.as_path())
}

fn check_path(path: &Path, limits: &Limits) -> Result<(), ArchiveError> {
    let depth = path
        .components()
        .filter(|c| matches!(c, Component::Normal(_)))
        .count();
    if depth > limits.path_depth {
        return Err(ArchiveError::Exceeded(
            Limit::PathDepth,
            limits.path_depth as u64,
        ));
    }
    if path.as_os_str().len() > limits.path_bytes {
        return Err(ArchiveError::Exceeded(
            Limit::PathBytes,
            limits.path_bytes as u64,
        ));
    }
    Ok(())
}

fn inspect(bytes: &[u8], budget: &Budget<'_>) -> Result<(), ArchiveError> {
    let limits = budget.limits;
    if bytes.len() as u64 > limits.compressed_bytes {
        return Err(ArchiveError::Exceeded(
            Limit::CompressedBytes,
            limits.compressed_bytes,
        ));
    }
    // The decompressed stream holds the files plus one header (and padding) per entry, long
    // names and the end marker. Bound all of it, including bytes after the tar end marker.
    let max = limits
        .expanded_bytes
        .saturating_add(
            limits
                .entries
                .saturating_mul(3 * 512 + limits.path_bytes as u64),
        )
        .saturating_add(1 << 20);
    let mut stream = Bounded {
        inner: MultiGzDecoder::new(bytes),
        read: 0,
        max,
        budget,
        exceeded: None,
    };
    let result = scan(&mut stream, budget);
    match (result, stream.exceeded.take()) {
        (_, Some(limit)) => Err(limit),
        (result, None) => result,
    }
}

fn scan<R: Read>(stream: &mut Bounded<'_, R>, budget: &Budget<'_>) -> Result<(), ArchiveError> {
    let limits = budget.limits;
    let mut archive = Archive::new(stream);
    let (mut entries, mut expanded) = (0u64, 0u64);
    for entry in archive.entries()? {
        budget.check()?;
        let entry = entry?;
        let header = entry.header();
        let kind = header.entry_type();
        if kind.is_symlink() || kind.is_hard_link() {
            return Err(ArchiveError::Refused(LINKS));
        }
        if kind.is_pax_global_extensions() {
            continue;
        }
        if !(kind.is_file() || kind.is_dir() || kind.is_contiguous() || kind.is_gnu_sparse()) {
            return Err(ArchiveError::Refused(
                "the repository archive contains a special file, which the sandbox does not support",
            ));
        }
        let path = entry.path()?;
        check_path(stripped(&path)?, limits)?;
        entries += 1;
        if entries > limits.entries {
            return Err(ArchiveError::Exceeded(Limit::Entries, limits.entries));
        }
        // A sparse file occupies its real size once unpacked, not its stored size.
        let size = match header.as_gnu().filter(|_| kind.is_gnu_sparse()) {
            Some(gnu) => gnu.real_size()?,
            None => entry.size(),
        };
        if size > limits.file_bytes {
            return Err(ArchiveError::Exceeded(Limit::FileBytes, limits.file_bytes));
        }
        expanded = expanded.saturating_add(size);
        if expanded > limits.expanded_bytes {
            return Err(ArchiveError::Exceeded(
                Limit::ExpandedBytes,
                limits.expanded_bytes,
            ));
        }
    }
    // The tar end marker can precede the gzip trailer. Verify that trailer as well.
    io::copy(&mut archive.into_inner(), &mut io::sink())?;
    Ok(())
}

pub fn validate(bytes: &[u8]) -> Result<(), ArchiveError> {
    validate_with(bytes, &Limits::default(), &|| false)
}

pub fn validate_with(
    bytes: &[u8],
    limits: &Limits,
    cancelled: &dyn Fn() -> bool,
) -> Result<(), ArchiveError> {
    let budget = Budget {
        limits,
        deadline: Instant::now() + limits.time,
        cancelled,
    };
    inspect(bytes, &budget)
}

pub fn extract(bytes: &[u8], dest: &Path, mask: u32) -> Result<Manifest, ArchiveError> {
    extract_with(bytes, dest, mask, &Limits::default(), &|| false)
}

/// Inspect, unpack and verify `bytes` into `dest` within `limits`, stopping when `cancelled`
/// returns true. On any error the staging directory is removed and `dest` is left as it was.
pub fn extract_with(
    bytes: &[u8],
    dest: &Path,
    mask: u32,
    limits: &Limits,
    cancelled: &dyn Fn() -> bool,
) -> Result<Manifest, ArchiveError> {
    let budget = Budget {
        limits,
        deadline: Instant::now() + limits.time,
        cancelled,
    };
    inspect(bytes, &budget)?;
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let name = dest
        .file_name()
        .ok_or(ArchiveError::Refused("a workspace directory is required"))?
        .to_string_lossy();
    fs::create_dir_all(parent)?;
    // TempDir removes the staging directory on every early return below.
    let stage = tempfile::Builder::new()
        .prefix(&format!("{name}.build-archive-"))
        .tempdir_in(parent)?;
    // Use the worker image's tar for platform-specific metadata. In particular, macOS
    // interprets AppleDouble records as extended attributes rather than workspace files.
    unpack(bytes, stage.path(), &budget)?;
    let manifest = verify(stage.path(), &budget)?;
    fs::set_permissions(stage.path(), fs::Permissions::from_mode(0o755 & !mask))?;
    budget.check()?;
    replace(stage.path(), dest)?;
    Ok(manifest)
}

/// Walk the unpacked tree: no links or special files, the same ceilings, and the manifest of
/// what was actually installed.
fn verify(root: &Path, budget: &Budget<'_>) -> Result<Manifest, ArchiveError> {
    let limits = budget.limits;
    let mut files: Vec<(String, String)> = Vec::new();
    let (mut entries, mut bytes) = (0u64, 0u64);
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        for item in fs::read_dir(&dir)? {
            budget.check()?;
            let item = item?;
            let path = item.path();
            let relative = path.strip_prefix(root).expect("inside the stage");
            check_path(relative, limits)?;
            entries += 1;
            if entries > limits.entries {
                return Err(ArchiveError::Exceeded(Limit::Entries, limits.entries));
            }
            let meta = fs::symlink_metadata(&path)?;
            if meta.file_type().is_symlink() {
                return Err(ArchiveError::Refused(LINKS));
            }
            if meta.is_dir() {
                pending.push(path);
                continue;
            }
            if !meta.is_file() {
                return Err(ArchiveError::Refused(
                    "the repository archive contains a special file, which the sandbox does not support",
                ));
            }
            if meta.len() > limits.file_bytes {
                return Err(ArchiveError::Exceeded(Limit::FileBytes, limits.file_bytes));
            }
            bytes = bytes.saturating_add(meta.len());
            if bytes > limits.expanded_bytes {
                return Err(ArchiveError::Exceeded(
                    Limit::ExpandedBytes,
                    limits.expanded_bytes,
                ));
            }
            let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
            let mut file = fs::File::open(&path)?;
            let mut buf = vec![0; 64 * 1024];
            loop {
                let n = file.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                hash.update(&buf[..n]);
            }
            files.push((
                relative.to_string_lossy().into_owned(),
                hex::encode(hash.finish()),
            ));
        }
    }
    let digest = crate::tree_revision(
        "archive",
        files
            .iter()
            .map(|(p, d)| (p.as_str(), Some(d.as_str())))
            .collect(),
    );
    Ok(Manifest {
        files: files.len() as u64,
        bytes,
        digest,
    })
}

fn unpack(bytes: &[u8], stage: &Path, budget: &Budget<'_>) -> Result<(), ArchiveError> {
    let mut child = Command::new("tar")
        .args(["-xzf", "-", "-C"])
        .arg(stage)
        .args([
            "--strip-components=1",
            "--no-same-owner",
            "--no-same-permissions",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let (sent, read, status) = std::thread::scope(|scope| {
        // A killed unpacker closes its end of the pipe, so the writer always finishes.
        let writer = scope.spawn(move || stdin.write_all(bytes));
        // Drain stderr while feeding the archive. Only the first diagnostic is returned.
        let reader = scope.spawn(move || {
            let mut first = Vec::new();
            stderr
                .by_ref()
                .take(800)
                .read_to_end(&mut first)
                .and_then(|_| io::copy(&mut stderr, &mut io::sink()))
                .map(|_| first)
        });
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) => {}
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err(ArchiveError::Io(e));
                }
            }
            if let Err(stop) = budget.check() {
                let _ = child.kill();
                let _ = child.wait();
                break Err(stop);
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        (
            writer.join().expect("archive writer"),
            reader.join().expect("archive diagnostics"),
            status,
        )
    });
    let status = status?;
    if !status.success() {
        let first = read?;
        let detail: String = String::from_utf8_lossy(&first).chars().take(200).collect();
        return Err(ArchiveError::Io(io::Error::other(detail)));
    }
    sent?;
    read?;
    Ok(())
}

// Keep callers' existing files until this archive has been completely decompressed and verified.
fn replace(stage: &Path, dest: &Path) -> io::Result<()> {
    match fs::rename(stage, dest) {
        Ok(()) => return Ok(()),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::DirectoryNotEmpty
                    | io::ErrorKind::AlreadyExists
                    | io::ErrorKind::NotADirectory
                    | io::ErrorKind::IsADirectory
            ) => {}
        Err(e) => return Err(e),
    }
    #[cfg(any(target_vendor = "apple", target_os = "linux"))]
    {
        use rustix::fs::{CWD, RenameFlags, renameat_with};
        use rustix::io::Errno;
        match renameat_with(CWD, stage, CWD, dest, RenameFlags::EXCHANGE) {
            Ok(()) => {
                // TempDir removes the old directory at the staging name when the caller returns.
                if !fs::symlink_metadata(stage)?.is_dir() {
                    fs::remove_file(stage)?;
                }
                return Ok(());
            }
            // Docker Desktop's shared mount returns ENOTEMPTY when it cannot exchange
            // populated directories even though the same kernel supports the operation.
            Err(Errno::NOTSUP | Errno::NOSYS | Errno::INVAL | Errno::NOTEMPTY) => {}
            Err(e) => return Err(e.into()),
        }
    }
    // Filesystems without atomic exchange can still retain the old directory on a failed move.
    let backup = tempfile::Builder::new()
        .prefix(&format!(
            "{}.previous-",
            stage.file_name().expect("staging name").to_string_lossy()
        ))
        .tempdir_in(stage.parent().expect("stage has a parent"))?;
    let old = backup.path().join("previous");
    fs::rename(dest, &old)?;
    if let Err(error) = fs::rename(stage, dest) {
        if let Err(restore) = fs::rename(&old, dest) {
            let kept = backup.keep();
            return Err(io::Error::other(format!(
                "workspace installation failed ({error}) and restoration failed ({restore}); previous workspace retained in {}",
                kept.display()
            )));
        }
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::GzEncoder};
    use std::cell::Cell;

    fn header(path: &str, kind: tar::EntryType, size: u64) -> tar::Header {
        let mut h = tar::Header::new_gnu();
        h.set_entry_type(kind);
        h.set_size(size);
        h.set_mode(if kind.is_dir() { 0o755 } else { 0o644 });
        h.set_mtime(0);
        h.set_path(path).unwrap();
        h.set_cksum();
        h
    }

    /// A gzip tarball with the GitHub-style `repo-sha/` prefix.
    fn tarball(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut b = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
        b.append(
            &header("repo-abc/", tar::EntryType::Directory, 0),
            io::empty(),
        )
        .unwrap();
        for (path, data) in files {
            let full = format!("repo-abc/{path}");
            let mut h = tar::Header::new_gnu();
            h.set_entry_type(tar::EntryType::Regular);
            h.set_size(data.len() as u64);
            h.set_mode(0o644);
            h.set_mtime(0);
            b.append_data(&mut h, &full, *data).unwrap();
        }
        b.into_inner().unwrap().finish().unwrap()
    }

    fn small() -> Limits {
        Limits {
            compressed_bytes: 1 << 20,
            expanded_bytes: 1 << 20,
            entries: 50,
            path_depth: 6,
            path_bytes: 120,
            file_bytes: 64 << 10,
            time: Duration::from_secs(30),
        }
    }

    fn leftovers(parent: &Path) -> Vec<String> {
        fs::read_dir(parent)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains("build-archive") || n.contains("previous"))
            .collect()
    }

    #[test]
    fn extracts_a_supported_archive_with_a_reproducible_manifest() {
        let tmp = tempfile::tempdir().unwrap();
        let bytes = tarball(&[("a.txt", b"one"), ("src/b.js", b"two")]);
        let first = extract_with(&bytes, &tmp.path().join("w"), 0o022, &small(), &|| false)
            .unwrap_or_else(|e| panic!("{}", e.message()));
        assert_eq!(first.files, 2);
        assert_eq!(first.bytes, 6);
        assert_eq!(
            fs::read_to_string(tmp.path().join("w/src/b.js")).unwrap(),
            "two"
        );
        let again = extract_with(&bytes, &tmp.path().join("v"), 0o022, &small(), &|| false)
            .ok()
            .unwrap();
        assert_eq!(first, again);
        assert!(first.digest.starts_with("sha256:"));
        let other = tarball(&[("a.txt", b"one"), ("src/b.js", b"TWO")]);
        let changed = extract_with(&other, &tmp.path().join("u"), 0o022, &small(), &|| false)
            .ok()
            .unwrap();
        assert_ne!(first.digest, changed.digest);
        assert!(leftovers(tmp.path()).is_empty());
    }

    #[test]
    fn refuses_an_archive_over_the_compressed_size() {
        let bytes = tarball(&[("a.txt", &[7u8; 4096])]);
        let limits = Limits {
            compressed_bytes: (bytes.len() - 1) as u64,
            ..small()
        };
        let e = validate_with(&bytes, &limits, &|| false).unwrap_err();
        assert_eq!(e.code(), "archive_too_large");
    }

    #[test]
    fn refuses_a_gzip_bomb_before_writing_anything() {
        // 8 MiB of zeros compresses to a few KiB: a decompression bomb for a 1 MiB budget.
        let zeros = vec![0u8; 8 << 20];
        let bytes = tarball(&[("bomb.bin", &zeros)]);
        assert!(bytes.len() < 64 << 10);
        let limits = Limits {
            file_bytes: 16 << 20,
            ..small()
        };
        let tmp = tempfile::tempdir().unwrap();
        let e = extract_with(&bytes, &tmp.path().join("w"), 0o022, &limits, &|| false).unwrap_err();
        assert_eq!(e.code(), "archive_expands_too_large");
        assert!(!tmp.path().join("w").exists());
        assert!(leftovers(tmp.path()).is_empty());
    }

    #[test]
    fn refuses_zero_padding_after_the_end_marker() {
        // A valid tar followed by a long run of zeros inside the same gzip stream.
        let mut b = tar::Builder::new(Vec::new());
        b.append(
            &header("repo-abc/", tar::EntryType::Directory, 0),
            io::empty(),
        )
        .unwrap();
        let mut raw = b.into_inner().unwrap();
        raw.extend(std::iter::repeat_n(0u8, 4 << 20));
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(&raw).unwrap();
        let bytes = gz.finish().unwrap();
        let e = validate_with(&bytes, &small(), &|| false).unwrap_err();
        assert_eq!(e.code(), "archive_expands_too_large");
    }

    #[test]
    fn refuses_a_single_file_over_the_limit() {
        let big = vec![1u8; (64 << 10) + 1];
        let e = validate_with(&tarball(&[("big.bin", &big)]), &small(), &|| false).unwrap_err();
        assert_eq!(e.code(), "archive_file_too_large");
    }

    #[test]
    fn refuses_too_many_entries() {
        let names: Vec<String> = (0..60).map(|i| format!("f{i}.txt")).collect();
        let files: Vec<(&str, &[u8])> = names.iter().map(|n| (n.as_str(), &b"x"[..])).collect();
        let e = validate_with(&tarball(&files), &small(), &|| false).unwrap_err();
        assert_eq!(e.code(), "archive_too_many_entries");
    }

    #[test]
    fn refuses_deep_and_long_paths() {
        let deep = "a/b/c/d/e/f/g/h.txt";
        let e = validate_with(&tarball(&[(deep, b"x")]), &small(), &|| false).unwrap_err();
        assert_eq!(e.code(), "archive_path_too_deep");
        let long = format!("{}.txt", "n".repeat(200));
        let e = validate_with(&tarball(&[(&long, b"x")]), &small(), &|| false).unwrap_err();
        assert_eq!(e.code(), "archive_path_too_long");
    }

    #[test]
    fn refuses_links_escaping_the_tree_and_devices() {
        for kind in [tar::EntryType::Symlink, tar::EntryType::Link] {
            let mut b = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
            let mut h = header("repo-abc/escape", kind, 0);
            h.set_link_name("../../../etc/passwd").unwrap();
            h.set_cksum();
            b.append(&h, io::empty()).unwrap();
            let bytes = b.into_inner().unwrap().finish().unwrap();
            let tmp = tempfile::tempdir().unwrap();
            let e = extract_with(&bytes, &tmp.path().join("w"), 0o022, &small(), &|| false)
                .unwrap_err();
            assert_eq!(e.message(), LINKS);
            assert!(!tmp.path().join("w").exists());
        }
        let mut b = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
        b.append(
            &header("repo-abc/dev", tar::EntryType::Char, 0),
            io::empty(),
        )
        .unwrap();
        let bytes = b.into_inner().unwrap().finish().unwrap();
        let e = validate_with(&bytes, &small(), &|| false).unwrap_err();
        assert_eq!(e.code(), "archive_refused");
        let mut b = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
        let mut h = tar::Header::new_gnu();
        h.set_entry_type(tar::EntryType::Regular);
        h.set_size(1);
        h.set_mode(0o644);
        // Write the raw name: the builder refuses `..` itself.
        h.as_old_mut().name[..20].copy_from_slice(b"repo-abc/../../x.txt");
        h.set_cksum();
        b.append(&h, &b"x"[..]).unwrap();
        let bytes = b.into_inner().unwrap().finish().unwrap();
        let e = validate_with(&bytes, &small(), &|| false).unwrap_err();
        assert_eq!(
            e.message(),
            "the repository archive contains a path outside the workspace"
        );
    }

    #[test]
    fn an_interrupted_extraction_installs_nothing_and_keeps_the_previous_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("w");
        extract_with(
            &tarball(&[("old.txt", b"old")]),
            &dest,
            0o022,
            &small(),
            &|| false,
        )
        .ok()
        .unwrap();
        let names: Vec<String> = (0..40).map(|i| format!("d{i}/f.txt")).collect();
        let files: Vec<(&str, &[u8])> = names.iter().map(|n| (n.as_str(), &b"new"[..])).collect();
        let bytes = tarball(&files);
        // The staging directory, once the unpacker created it.
        let staged = |file: &str| {
            fs::read_dir(tmp.path())
                .unwrap()
                .filter_map(Result::ok)
                .filter(|e| e.file_name().to_string_lossy().contains("build-archive"))
                .any(|e| e.path().join(file).exists())
        };
        // Cancel during inspection, once the unpacker started writing, and once every file is
        // unpacked (during verification or right before installation).
        let calls = Cell::new(0);
        type Point<'a> = (&'a str, Box<dyn Fn() -> bool + 'a>);
        let points: [Point; 3] = [
            (
                "inspection",
                Box::new(|| {
                    calls.set(calls.get() + 1);
                    calls.get() > 3
                }),
            ),
            ("unpacking", Box::new(|| staged("d0"))),
            ("verification", Box::new(|| staged("d39/f.txt"))),
        ];
        for (phase, cancelled) in &points {
            let e = extract_with(&bytes, &dest, 0o022, &small(), cancelled.as_ref()).unwrap_err();
            assert_eq!(e.code(), "archive_interrupted", "{phase}");
            assert_eq!(fs::read_to_string(dest.join("old.txt")).unwrap(), "old");
            assert!(!dest.join("d0").exists());
            assert!(leftovers(tmp.path()).is_empty(), "{phase}");
        }
    }

    #[test]
    fn a_deadline_stops_extraction_and_cleans_up() {
        let tmp = tempfile::tempdir().unwrap();
        let limits = Limits {
            time: Duration::ZERO,
            ..small()
        };
        let e = extract_with(
            &tarball(&[("a.txt", b"x")]),
            &tmp.path().join("w"),
            0o022,
            &limits,
            &|| false,
        )
        .unwrap_err();
        assert_eq!(e.code(), "archive_timed_out");
        assert!(!tmp.path().join("w").exists());
        assert!(leftovers(tmp.path()).is_empty());
    }
}
