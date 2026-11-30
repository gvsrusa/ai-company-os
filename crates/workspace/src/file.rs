//! Look up a file under a trusted workspace root. Each directory descriptor pins the directory
//! used for the next lookup even if another process replaces the corresponding path.
use ring::digest::{Context, SHA256};
use rustix::{
    fd::OwnedFd,
    fs::{self, AtFlags, FileType, Mode, OFlags},
    io::Errno,
};
use std::{
    fs::File,
    io::{self, Read},
    path::{Component, Path},
};

#[derive(Clone, Copy)]
pub enum Operation {
    Write,
    Delete,
}
pub enum FileRevision {
    Missing,
    Digest(String),
    Refused(String),
}

impl Operation {
    fn symlink(self) -> FileRevision {
        FileRevision::Refused(
            match self {
                Self::Write => "symlinks are not followed",
                Self::Delete => "symlinks are not followed; nothing was deleted",
            }
            .into(),
        )
    }
    fn irregular(self, label: &str, directory: bool) -> FileRevision {
        let detail = match self {
            Self::Write => format!("{label} is not a regular file; nothing was written"),
            Self::Delete if directory => format!(
                "{label} is a directory, not a regular file; workspace_delete deletes one file; nothing was deleted"
            ),
            Self::Delete => format!("{label} is not a regular file; nothing was deleted"),
        };
        FileRevision::Refused(detail)
    }
}
fn missing(e: Errno) -> bool {
    e == Errno::NOENT || e == Errno::NOTDIR
}
pub fn file_revision(
    root: &Path,
    relative: &Path,
    label: &str,
    action: Operation,
) -> io::Result<FileRevision> {
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::NOFOLLOW;
    let mut dir: OwnedFd = match fs::open(root, flags, Mode::empty()) {
        Ok(fd) => fd,
        Err(e)
            if e == Errno::NOTDIR
                && std::fs::symlink_metadata(root).is_ok_and(|s| s.is_symlink()) =>
        {
            return Ok(action.symlink());
        }
        Err(e) if missing(e) => return Ok(FileRevision::Missing),
        Err(e) if e == Errno::LOOP => return Ok(action.symlink()),
        Err(e) => return Err(e.into()),
    };
    let mut parts = relative.components().peekable();
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else {
            return Ok(FileRevision::Refused("path escapes the workspace".into()));
        };
        // Refuse non-regular entries before attempting to open devices, sockets or FIFOs.
        let stat = match fs::statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(s) => s,
            Err(e) if missing(e) => return Ok(FileRevision::Missing),
            Err(e) => return Err(e.into()),
        };
        let kind = FileType::from_raw_mode(stat.st_mode);
        if kind == FileType::Symlink {
            return Ok(if parts.peek().is_some() {
                FileRevision::Refused("symlinks are not followed".into())
            } else {
                action.symlink()
            });
        }
        if parts.peek().is_some() {
            if kind != FileType::Directory {
                return Ok(FileRevision::Missing);
            }
            dir = match fs::openat(&dir, name, flags, Mode::empty()) {
                Ok(fd) => fd,
                Err(e) if e == Errno::LOOP || e == Errno::NOTDIR => {
                    return Ok(FileRevision::Refused(
                        "workspace directory changed during revision check; read the file again"
                            .into(),
                    ));
                }
                Err(e) if missing(e) => return Ok(FileRevision::Missing),
                Err(e) => return Err(e.into()),
            };
            continue;
        }
        if kind != FileType::RegularFile {
            return Ok(action.irregular(label, kind == FileType::Directory));
        }
        let fd = match fs::openat(
            &dir,
            name,
            OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NONBLOCK | OFlags::NOFOLLOW,
            Mode::empty(),
        ) {
            Ok(fd) => fd,
            Err(e) if e == Errno::LOOP => return Ok(action.symlink()),
            Err(e) if missing(e) => return Ok(FileRevision::Missing),
            Err(e) => return Err(e.into()),
        };
        let mut f = File::from(fd);
        let metadata = f.metadata()?;
        if !metadata.is_file() {
            return Ok(action.irregular(label, metadata.is_dir()));
        }
        let mut hash = Context::new(&SHA256);
        let mut buf = [0_u8; 65536];
        loop {
            let len = match f.read(&mut buf) {
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                r => r?,
            };
            if len == 0 {
                break;
            }
            hash.update(&buf[..len]);
        }
        return Ok(FileRevision::Digest(format!(
            "sha256:{}",
            hex::encode(hash.finish())
        )));
    }
    Ok(action.irregular(label, true))
}
