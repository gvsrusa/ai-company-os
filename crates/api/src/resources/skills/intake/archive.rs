//! Bounded intake input (ADR-0223 addendum). Every source becomes a list of entries — path, type,
//! executable bit and bytes — under one set of ceilings that are checked before anything is
//! expanded or evaluated, so a rejected sibling package costs no more than an accepted one: the
//! input size, the number of entries, path depth and length, the declared and the actual expanded
//! size, and the wall-clock time. A ZIP is read in memory from its central directory; nothing is
//! written to disk. Encrypted entries, ZIP64, multi-disk archives and compression methods other
//! than stored/deflate are refused.
use flate2::{Crc, read::DeflateDecoder};
use std::{
    io::Read,
    time::{Duration, Instant},
};

/// Ceilings of one intake.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Limits {
    /// Bytes received: the archive, or the sum of the uploaded files.
    pub input_bytes: usize,
    /// Sum of every entry's size once expanded (declared and actual).
    pub expanded_bytes: usize,
    /// Files and directories in the input.
    pub entries: usize,
    /// Path segments of one entry.
    pub depth: usize,
    /// Bytes of one entry's path.
    pub path_bytes: usize,
    /// Candidate packages in one intake.
    pub packages: usize,
    /// Wall-clock time to read and expand the input.
    pub time: Duration,
}

pub(crate) const LIMITS: Limits = Limits {
    input_bytes: 512 * 1024,
    expanded_bytes: 2 * 1024 * 1024,
    entries: 256,
    depth: 6,
    path_bytes: 600,
    packages: 16,
    time: Duration::from_secs(2),
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    File,
    Directory,
    Symlink,
    Special,
}

impl Kind {
    pub(crate) fn parse(s: &str) -> Option<Self> {
        match s {
            "file" => Some(Self::File),
            "directory" => Some(Self::Directory),
            "symlink" => Some(Self::Symlink),
            "special" => Some(Self::Special),
            _ => None,
        }
    }
}

/// One uploaded or archived entry, as received (path not yet normalized).
#[derive(Clone, Debug)]
pub(crate) struct Entry {
    pub path: String,
    pub kind: Kind,
    pub executable: bool,
    pub bytes: Vec<u8>,
}

/// Why the whole input was refused before any candidate was evaluated.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    /// A ceiling was exceeded (413).
    TooLarge(String),
    /// The input is not a readable archive (400).
    Unreadable(String),
}

fn too_large(what: &str, limit: usize) -> Refusal {
    Refusal::TooLarge(format!(
        "The upload exceeds its {what} limit of {limit}. Nothing was imported."
    ))
}

/// The ceilings that apply to any list of entries (uploaded files or an expanded archive).
pub(crate) fn check_entries(entries: &[Entry], limits: &Limits) -> Result<(), Refusal> {
    if entries.len() > limits.entries {
        return Err(too_large("entry count", limits.entries));
    }
    let mut total = 0usize;
    for e in entries {
        if e.path.len() > limits.path_bytes {
            return Err(too_large("path length (bytes)", limits.path_bytes));
        }
        if e.path.split('/').filter(|s| !s.is_empty()).count() > limits.depth {
            return Err(too_large("folder depth", limits.depth));
        }
        total = total.saturating_add(e.bytes.len());
    }
    if total > limits.expanded_bytes {
        return Err(too_large("expanded size (bytes)", limits.expanded_bytes));
    }
    Ok(())
}

fn u16_at(b: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_le_bytes(b.get(at..at + 2)?.try_into().ok()?))
}
fn u32_at(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

fn unreadable(why: &str) -> Refusal {
    Refusal::Unreadable(format!(
        "The ZIP archive cannot be read: {why}. Nothing was imported."
    ))
}

struct Header {
    name: String,
    method: u16,
    crc: u32,
    compressed: usize,
    size: usize,
    unix_mode: Option<u32>,
    local: usize,
}

/// Reads a ZIP held in memory into entries. Every ceiling is checked against the central
/// directory before any entry is expanded, then again against the actual bytes.
pub(crate) fn unzip(bytes: &[u8], limits: &Limits) -> Result<Vec<Entry>, Refusal> {
    let started = Instant::now();
    if bytes.len() > limits.input_bytes {
        return Err(too_large("archive size (bytes)", limits.input_bytes));
    }
    // The end-of-central-directory record: within the last 22 + 65535 bytes.
    let floor = bytes.len().saturating_sub(22 + 0xFFFF);
    let eocd = (floor..=bytes.len().saturating_sub(22))
        .rev()
        .find(|&i| u32_at(bytes, i) == Some(0x0605_4b50))
        .ok_or_else(|| unreadable("it has no end-of-central-directory record"))?;
    let disk = u16_at(bytes, eocd + 4).unwrap_or(1);
    let cd_disk = u16_at(bytes, eocd + 6).unwrap_or(1);
    let count = u16_at(bytes, eocd + 10).unwrap_or(0) as usize;
    let cd_size = u32_at(bytes, eocd + 12).unwrap_or(0) as usize;
    let cd_offset = u32_at(bytes, eocd + 16).unwrap_or(u32::MAX) as usize;
    if disk != 0 || cd_disk != 0 || count == 0xFFFF || cd_offset == 0xFFFF_FFFF {
        return Err(unreadable("multi-disk and ZIP64 archives are not accepted"));
    }
    if count > limits.entries {
        return Err(too_large("entry count", limits.entries));
    }
    let cd = bytes
        .get(cd_offset..cd_offset.saturating_add(cd_size))
        .ok_or_else(|| unreadable("its central directory is outside the file"))?;
    let mut headers = Vec::with_capacity(count);
    let mut at = 0usize;
    let mut declared = 0usize;
    for _ in 0..count {
        if u32_at(cd, at) != Some(0x0201_4b50) {
            return Err(unreadable("its central directory is malformed"));
        }
        let made_by = u16_at(cd, at + 4).unwrap_or(0);
        let flags = u16_at(cd, at + 8).unwrap_or(0);
        let method = u16_at(cd, at + 10).unwrap_or(0);
        let crc = u32_at(cd, at + 16).unwrap_or(0);
        let compressed = u32_at(cd, at + 20).unwrap_or(u32::MAX) as usize;
        let size = u32_at(cd, at + 24).unwrap_or(u32::MAX) as usize;
        let name_len = u16_at(cd, at + 28).unwrap_or(0) as usize;
        let extra_len = u16_at(cd, at + 30).unwrap_or(0) as usize;
        let comment_len = u16_at(cd, at + 32).unwrap_or(0) as usize;
        let external = u32_at(cd, at + 38).unwrap_or(0);
        let local = u32_at(cd, at + 42).unwrap_or(u32::MAX) as usize;
        let raw = cd
            .get(at + 46..at + 46 + name_len)
            .ok_or_else(|| unreadable("its central directory is malformed"))?;
        if flags & 1 != 0 {
            return Err(unreadable("encrypted entries are not accepted"));
        }
        if compressed == 0xFFFF_FFFF || size == 0xFFFF_FFFF || local == 0xFFFF_FFFF {
            return Err(unreadable("multi-disk and ZIP64 archives are not accepted"));
        }
        if name_len > limits.path_bytes {
            return Err(too_large("path length (bytes)", limits.path_bytes));
        }
        let name = std::str::from_utf8(raw)
            .map_err(|_| unreadable("an entry name is not UTF-8"))?
            .to_owned();
        declared = declared.saturating_add(size);
        if declared > limits.expanded_bytes {
            return Err(too_large("expanded size (bytes)", limits.expanded_bytes));
        }
        headers.push(Header {
            name,
            method,
            crc,
            compressed,
            size,
            unix_mode: (made_by >> 8 == 3).then_some(external >> 16),
            local,
        });
        at += 46 + name_len + extra_len + comment_len;
    }
    let names: Vec<Entry> = headers
        .iter()
        .map(|h| Entry {
            path: h.name.clone(),
            kind: Kind::File,
            executable: false,
            bytes: vec![],
        })
        .collect();
    check_entries(&names, limits)?;
    let mut out = Vec::with_capacity(headers.len());
    let mut expanded = 0usize;
    for h in headers {
        if started.elapsed() > limits.time {
            return Err(Refusal::TooLarge(format!(
                "The archive took longer than {} s to read. Nothing was imported.",
                limits.time.as_secs()
            )));
        }
        let mode = h.unix_mode.unwrap_or(0);
        let kind = match mode & 0o170000 {
            0o120000 => Kind::Symlink,
            0o040000 => Kind::Directory,
            0 | 0o100000 if h.name.ends_with('/') => Kind::Directory,
            0 | 0o100000 => Kind::File,
            _ => Kind::Special,
        };
        let executable = kind == Kind::File && mode & 0o111 != 0;
        if u32_at(bytes, h.local) != Some(0x0403_4b50) {
            return Err(unreadable("an entry's local header is missing"));
        }
        let start = h.local
            + 30
            + u16_at(bytes, h.local + 26).unwrap_or(0) as usize
            + u16_at(bytes, h.local + 28).unwrap_or(0) as usize;
        let data = bytes
            .get(start..start.saturating_add(h.compressed))
            .ok_or_else(|| unreadable("an entry is outside the file"))?;
        let content = if kind == Kind::Directory {
            vec![]
        } else {
            let mut buf = Vec::with_capacity(h.size.min(limits.expanded_bytes));
            let cap = (h.size as u64) + 1;
            match h.method {
                0 => buf.extend_from_slice(data),
                8 => {
                    DeflateDecoder::new(data)
                        .take(cap)
                        .read_to_end(&mut buf)
                        .map_err(|_| unreadable("an entry is not valid deflate data"))?;
                }
                _ => {
                    return Err(unreadable("only stored and deflate entries are accepted"));
                }
            }
            if buf.len() != h.size {
                return Err(unreadable(
                    "an entry expands to a different size than it declares",
                ));
            }
            let mut crc = Crc::new();
            crc.update(&buf);
            if crc.sum() != h.crc {
                return Err(unreadable("an entry fails its checksum"));
            }
            buf
        };
        expanded = expanded.saturating_add(content.len());
        if expanded > limits.expanded_bytes {
            return Err(too_large("expanded size (bytes)", limits.expanded_bytes));
        }
        out.push(Entry {
            path: h.name,
            kind,
            executable,
            bytes: content,
        });
    }
    if started.elapsed() > limits.time {
        return Err(Refusal::TooLarge(format!(
            "The archive took longer than {} s to read. Nothing was imported.",
            limits.time.as_secs()
        )));
    }
    Ok(out)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use flate2::{Compression, write::DeflateEncoder};
    use std::io::Write;

    /// A ZIP of `(name, unix mode, bytes, deflate)` entries, as a Unix zip tool writes it.
    pub(crate) fn zip(entries: &[(&str, u32, &[u8], bool)]) -> Vec<u8> {
        let mut out = vec![];
        let mut cd = vec![];
        for (name, mode, data, deflate) in entries {
            let mut crc = Crc::new();
            crc.update(data);
            let body = if *deflate {
                let mut e = DeflateEncoder::new(vec![], Compression::default());
                e.write_all(data).unwrap();
                e.finish().unwrap()
            } else {
                data.to_vec()
            };
            let method: u16 = if *deflate { 8 } else { 0 };
            let offset = out.len() as u32;
            out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
            out.extend_from_slice(&[20, 0, 0, 0]);
            out.extend_from_slice(&method.to_le_bytes());
            out.extend_from_slice(&[0, 0, 0, 0]);
            out.extend_from_slice(&crc.sum().to_le_bytes());
            out.extend_from_slice(&(body.len() as u32).to_le_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(&(name.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(name.as_bytes());
            out.extend_from_slice(&body);
            cd.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
            cd.extend_from_slice(&(0x0300u16 | 20).to_le_bytes());
            cd.extend_from_slice(&[20, 0, 0, 0]);
            cd.extend_from_slice(&method.to_le_bytes());
            cd.extend_from_slice(&[0, 0, 0, 0]);
            cd.extend_from_slice(&crc.sum().to_le_bytes());
            cd.extend_from_slice(&(body.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(name.len() as u16).to_le_bytes());
            cd.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0]);
            cd.extend_from_slice(&(mode << 16).to_le_bytes());
            cd.extend_from_slice(&offset.to_le_bytes());
            cd.extend_from_slice(name.as_bytes());
        }
        let cd_offset = out.len() as u32;
        out.extend_from_slice(&cd);
        out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        out.extend_from_slice(&[0, 0, 0, 0]);
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(cd.len() as u32).to_le_bytes());
        out.extend_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    #[test]
    fn reads_stored_and_deflated_entries_with_their_types() {
        let z = zip(&[
            ("pkg/", 0o040755, b"", false),
            ("pkg/SKILL.md", 0o100644, b"---\nname: A\n---\nDo it.", true),
            ("pkg/run.sh", 0o100755, b"echo", false),
            ("pkg/link", 0o120777, b"../../etc/passwd", false),
            ("pkg/fifo", 0o010644, b"", false),
        ]);
        let e = unzip(&z, &LIMITS).unwrap();
        let kinds: Vec<_> = e
            .iter()
            .map(|e| (e.path.as_str(), e.kind, e.executable))
            .collect();
        assert_eq!(
            kinds,
            vec![
                ("pkg/", Kind::Directory, false),
                ("pkg/SKILL.md", Kind::File, false),
                ("pkg/run.sh", Kind::File, true),
                ("pkg/link", Kind::Symlink, false),
                ("pkg/fifo", Kind::Special, false),
            ]
        );
        assert_eq!(e[1].bytes, b"---\nname: A\n---\nDo it.");
    }

    #[test]
    fn bounds_expansion_entries_depth_and_input_before_reading() {
        let big = vec![b'a'; 300 * 1024];
        let bomb = zip(&[
            ("a.txt", 0o100644, &big, true),
            ("b.txt", 0o100644, &big, true),
            ("c.txt", 0o100644, &big, true),
            ("d.txt", 0o100644, &big, true),
            ("e.txt", 0o100644, &big, true),
            ("f.txt", 0o100644, &big, true),
            ("g.txt", 0o100644, &big, true),
        ]);
        assert!(bomb.len() < LIMITS.input_bytes, "compresses small");
        assert!(matches!(unzip(&bomb, &LIMITS), Err(Refusal::TooLarge(_))));
        let deep = zip(&[("a/b/c/d/e/f/g/SKILL.md", 0o100644, b"x", false)]);
        assert!(matches!(unzip(&deep, &LIMITS), Err(Refusal::TooLarge(_))));
        let few = Limits {
            entries: 1,
            ..LIMITS
        };
        let two = zip(&[("a", 0o100644, b"x", false), ("b", 0o100644, b"y", false)]);
        assert!(matches!(unzip(&two, &few), Err(Refusal::TooLarge(_))));
        let small = Limits {
            input_bytes: 10,
            ..LIMITS
        };
        assert!(matches!(unzip(&two, &small), Err(Refusal::TooLarge(_))));
        assert!(matches!(
            unzip(b"not a zip at all, just text", &LIMITS),
            Err(Refusal::Unreadable(_))
        ));
    }

    #[test]
    fn refuses_lying_sizes_and_bad_checksums() {
        let mut z = zip(&[("SKILL.md", 0o100644, b"hello", false)]);
        // Corrupt one byte of the stored data: the checksum no longer matches.
        let at = 30 + "SKILL.md".len();
        z[at] = b'j';
        assert!(matches!(unzip(&z, &LIMITS), Err(Refusal::Unreadable(_))));
    }
}
