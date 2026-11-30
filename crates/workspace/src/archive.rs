//! Extract GitHub's gzip archives into an isolated working copy with the leading path removed.
use flate2::read::MultiGzDecoder;
use std::{
    fs, io,
    io::{Read, Write},
    os::unix::fs::PermissionsExt,
    path::{Component, Path},
    process::{Command, Stdio},
};
use tar::Archive;

const LINKS: &str =
    "the repository archive contains symbolic or hard links, which the sandbox does not support";

pub enum ArchiveError {
    Refused(&'static str),
    Io(io::Error),
}
impl From<io::Error> for ArchiveError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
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

pub fn validate(bytes: &[u8]) -> Result<(), ArchiveError> {
    let mut archive = Archive::new(MultiGzDecoder::new(bytes));
    for entry in archive.entries()? {
        let entry = entry?;
        let kind = entry.header().entry_type();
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
        stripped(&entry.path()?)?;
    }
    // The tar end marker can precede the gzip trailer. Verify that trailer as well.
    io::copy(&mut archive.into_inner(), &mut io::sink())?;
    Ok(())
}

pub fn extract(bytes: &[u8], dest: &Path, mask: u32) -> Result<(), ArchiveError> {
    validate(bytes)?;
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let name = dest
        .file_name()
        .ok_or(ArchiveError::Refused("a workspace directory is required"))?
        .to_string_lossy();
    fs::create_dir_all(parent)?;
    let stage = tempfile::Builder::new()
        .prefix(&format!("{name}.build-archive-"))
        .tempdir_in(parent)?;
    // Use the worker image's tar for platform-specific metadata. In particular, macOS
    // interprets AppleDouble records as extended attributes rather than workspace files.
    unpack(bytes, stage.path())?;
    fs::set_permissions(stage.path(), fs::Permissions::from_mode(0o755 & !mask))?;
    replace(stage.path(), dest)?;
    Ok(())
}

fn unpack(bytes: &[u8], stage: &Path) -> io::Result<()> {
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
        let writer = scope.spawn(move || stdin.write_all(bytes));
        // Drain stderr while feeding the archive. Only the first diagnostic is returned.
        let mut first = Vec::new();
        let read = stderr
            .by_ref()
            .take(800)
            .read_to_end(&mut first)
            .and_then(|_| io::copy(&mut stderr, &mut io::sink()))
            .map(|_| first);
        drop(stderr);
        (writer.join().expect("archive writer"), read, child.wait())
    });
    if !status?.success() {
        let first = read?;
        let detail: String = String::from_utf8_lossy(&first).chars().take(200).collect();
        return Err(io::Error::other(detail));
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
