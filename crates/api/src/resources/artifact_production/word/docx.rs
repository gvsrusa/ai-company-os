//! The Word validator's own bounded package reader (ADR-0238 addendum). It shares nothing with the
//! producer: it walks the ZIP end-of-central-directory record and central directory itself,
//! inflates each entry with a raw DEFLATE decoder, checks every entry's CRC-32 and size, and scans
//! XML with a small scanner of its own. Encrypted, ZIP64, duplicate, unsafe, oversized or
//! over-expanding entries are refused.
use std::collections::BTreeMap;
use std::io::Read as _;

const ENTRIES_MAX: usize = 300;
const ENTRY_BYTES_MAX: u64 = 16 * 1024 * 1024;
const TOTAL_BYTES_MAX: u64 = 64 * 1024 * 1024;
const RATIO_MAX: u64 = 200;

/// A refused package: `reason` is `archive_malformed` or `archive_oversized`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::resources) struct Refused {
    pub reason: &'static str,
    pub detail: String,
}

fn refused(reason: &'static str, detail: impl Into<String>) -> Refused {
    Refused {
        reason,
        detail: detail.into(),
    }
}

fn u16_at(b: &[u8], i: usize) -> Option<u16> {
    b.get(i..i + 2).map(|s| u16::from_le_bytes([s[0], s[1]]))
}

fn u32_at(b: &[u8], i: usize) -> Option<u32> {
    b.get(i..i + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

/// Every entry of a package, inflated and CRC-checked.
pub(in crate::resources) fn entries(bytes: &[u8]) -> Result<BTreeMap<String, Vec<u8>>, Refused> {
    let bad = |d: &str| refused("archive_malformed", d.to_owned());
    if bytes.len() < 22 {
        return Err(bad("Not a ZIP package (too short)."));
    }
    let floor = bytes.len().saturating_sub(22 + 65_535);
    let eocd = (floor..=bytes.len() - 22)
        .rev()
        .find(|&i| u32_at(bytes, i) == Some(0x0605_4b50))
        .ok_or_else(|| bad("Not a ZIP package (no end record)."))?;
    let disk = u16_at(bytes, eocd + 4).unwrap_or(1);
    let cd_disk = u16_at(bytes, eocd + 6).unwrap_or(1);
    let count = u16_at(bytes, eocd + 10).unwrap_or(0) as usize;
    let cd_size = u32_at(bytes, eocd + 12).unwrap_or(u32::MAX) as usize;
    let cd_off = u32_at(bytes, eocd + 16).unwrap_or(u32::MAX) as usize;
    if disk != 0 || cd_disk != 0 || count == 0xFFFF || cd_off == u32::MAX as usize {
        return Err(bad("Split or ZIP64 packages are not accepted."));
    }
    if count > ENTRIES_MAX {
        return Err(refused("archive_oversized", format!("The package has {count} entries (at most {ENTRIES_MAX}).")));
    }
    if cd_off.checked_add(cd_size).is_none_or(|end| end > eocd) {
        return Err(bad("The central directory lies outside the package."));
    }
    let mut out = BTreeMap::new();
    let mut total = 0u64;
    let mut at = cd_off;
    for _ in 0..count {
        if u32_at(bytes, at) != Some(0x0201_4b50) {
            return Err(bad("A central directory entry is damaged."));
        }
        let flags = u16_at(bytes, at + 8).ok_or_else(|| bad("Truncated entry."))?;
        let method = u16_at(bytes, at + 10).ok_or_else(|| bad("Truncated entry."))?;
        let crc = u32_at(bytes, at + 16).ok_or_else(|| bad("Truncated entry."))?;
        let csize = u64::from(u32_at(bytes, at + 20).ok_or_else(|| bad("Truncated entry."))?);
        let usize_ = u64::from(u32_at(bytes, at + 24).ok_or_else(|| bad("Truncated entry."))?);
        let nlen = u16_at(bytes, at + 28).ok_or_else(|| bad("Truncated entry."))? as usize;
        let xlen = u16_at(bytes, at + 30).ok_or_else(|| bad("Truncated entry."))? as usize;
        let clen = u16_at(bytes, at + 32).ok_or_else(|| bad("Truncated entry."))? as usize;
        let local = u32_at(bytes, at + 42).ok_or_else(|| bad("Truncated entry."))? as usize;
        let name = bytes
            .get(at + 46..at + 46 + nlen)
            .and_then(|n| std::str::from_utf8(n).ok())
            .ok_or_else(|| bad("An entry name is not readable."))?
            .to_owned();
        at += 46 + nlen + xlen + clen;
        if flags & 1 != 0 {
            return Err(bad("Encrypted entries are not accepted."));
        }
        if name.starts_with('/') || name.contains('\\') || name.split('/').any(|p| p == "..") {
            return Err(refused("archive_malformed", format!("Unsafe entry name “{name}”.")));
        }
        if usize_ > ENTRY_BYTES_MAX || usize_ > csize.max(1).saturating_mul(RATIO_MAX).max(64 * 1024) {
            return Err(refused("archive_oversized", format!("Entry “{name}” expands too far.")));
        }
        total += usize_;
        if total > TOTAL_BYTES_MAX {
            return Err(refused("archive_oversized", "The package expands past its bound."));
        }
        if u32_at(bytes, local) != Some(0x0403_4b50) {
            return Err(refused("archive_malformed", format!("Entry “{name}” has no local header.")));
        }
        let lname = u16_at(bytes, local + 26).ok_or_else(|| bad("Truncated local header."))? as usize;
        let lextra = u16_at(bytes, local + 28).ok_or_else(|| bad("Truncated local header."))? as usize;
        let start = local + 30 + lname + lextra;
        let data = bytes
            .get(start..start + csize as usize)
            .ok_or_else(|| refused("archive_malformed", format!("Entry “{name}” is truncated.")))?;
        if name.ends_with('/') {
            continue;
        }
        let mut buf = Vec::with_capacity(usize_ as usize);
        match method {
            0 => buf.extend_from_slice(data),
            8 => {
                flate2::read::DeflateDecoder::new(data)
                    .take(usize_ + 1)
                    .read_to_end(&mut buf)
                    .map_err(|_| refused("archive_malformed", format!("Entry “{name}” does not inflate.")))?;
            }
            m => return Err(refused("archive_malformed", format!("Entry “{name}” uses compression method {m}."))),
        }
        if buf.len() as u64 != usize_ {
            return Err(refused("archive_malformed", format!("Entry “{name}” misstates its size.")));
        }
        let mut c = flate2::Crc::new();
        c.update(&buf);
        if c.sum() != crc {
            return Err(refused("archive_malformed", format!("Entry “{name}” fails its CRC.")));
        }
        if out.insert(name.clone(), buf).is_some() {
            return Err(refused("archive_malformed", format!("Entry “{name}” appears twice.")));
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, PartialEq)]
pub(in crate::resources) enum Ev {
    /// Local name, prefix, attributes by local name, self-closing.
    Open(String, String, Vec<(String, String)>, bool),
    Close(String),
    Text(String),
}

fn split_name(q: &str) -> (String, String) {
    match q.split_once(':') {
        Some((p, l)) => (p.to_owned(), l.to_owned()),
        None => (String::new(), q.to_owned()),
    }
}

fn decode(s: &str) -> Result<String, String> {
    let mut out = String::with_capacity(s.len());
    let mut it = s.split('&');
    out.push_str(it.next().unwrap_or(""));
    for piece in it {
        let (ent, rest) = piece.split_once(';').ok_or("An entity is not terminated.")?;
        let c = match ent {
            "amp" => '&',
            "lt" => '<',
            "gt" => '>',
            "quot" => '"',
            "apos" => '\'',
            _ => {
                let n = if let Some(h) = ent.strip_prefix("#x").or_else(|| ent.strip_prefix("#X")) {
                    u32::from_str_radix(h, 16).ok()
                } else {
                    ent.strip_prefix('#').and_then(|d| d.parse().ok())
                };
                n.and_then(char::from_u32).ok_or("An unknown entity is used.")?
            }
        };
        out.push(c);
        out.push_str(rest);
    }
    Ok(out)
}

/// Scan XML into events. Declarations of document types are refused; comments and processing
/// instructions are skipped.
pub(in crate::resources) fn scan(xml: &str) -> Result<Vec<Ev>, String> {
    let b = xml.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'<' {
            let end = xml[i..].find('<').map_or(b.len(), |n| i + n);
            out.push(Ev::Text(decode(&xml[i..end])?));
            i = end;
            continue;
        }
        let rest = &xml[i..];
        if rest.starts_with("<?") {
            i += rest.find("?>").ok_or("A processing instruction is not closed.")? + 2;
        } else if rest.starts_with("<!--") {
            i += rest.find("-->").ok_or("A comment is not closed.")? + 3;
        } else if let Some(r) = rest.strip_prefix("<![CDATA[") {
            let end = r.find("]]>").ok_or("A CDATA section is not closed.")?;
            out.push(Ev::Text(r[..end].to_owned()));
            i += 9 + end + 3;
        } else if rest.starts_with("<!") {
            return Err("Document type declarations are not accepted.".into());
        } else if let Some(r) = rest.strip_prefix("</") {
            let end = r.find('>').ok_or("A closing tag is not closed.")?;
            out.push(Ev::Close(split_name(r[..end].trim()).1));
            i += 2 + end + 1;
        } else {
            let mut q: Option<u8> = None;
            let mut end = None;
            for (k, &c) in b[i + 1..].iter().enumerate() {
                match q {
                    Some(x) if c == x => q = None,
                    Some(_) => {}
                    None if c == b'"' || c == b'\'' => q = Some(c),
                    None if c == b'>' => {
                        end = Some(i + 1 + k);
                        break;
                    }
                    None => {}
                }
            }
            let end = end.ok_or("A tag is not closed.")?;
            let mut inner = &xml[i + 1..end];
            let empty = inner.ends_with('/');
            if empty {
                inner = &inner[..inner.len() - 1];
            }
            let name_end = inner.find(char::is_whitespace).unwrap_or(inner.len());
            let (prefix, local) = split_name(&inner[..name_end]);
            if local.is_empty() {
                return Err("A tag has no name.".into());
            }
            let mut attrs = Vec::new();
            let mut a = inner[name_end..].trim_start();
            while !a.is_empty() {
                let eq = a.find('=').ok_or("An attribute has no value.")?;
                let key = split_name(a[..eq].trim()).1;
                let v = a[eq + 1..].trim_start();
                let quote = v.chars().next().ok_or("An attribute value is missing.")?;
                if quote != '"' && quote != '\'' {
                    return Err("An attribute value is not quoted.".into());
                }
                let close = v[1..].find(quote).ok_or("An attribute value is not closed.")?;
                attrs.push((key, decode(&v[1..1 + close])?));
                a = v[close + 2..].trim_start();
            }
            out.push(Ev::Open(local, prefix, attrs, empty));
            i = end + 1;
        }
    }
    Ok(out)
}

pub(in crate::resources) fn attr<'a>(attrs: &'a [(String, String)], key: &str) -> Option<&'a str> {
    attrs.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    #[test]
    fn scans_and_decodes() {
        let ev = scan("<?xml?><w:p a='x&amp;y'><w:t>a&lt;b&#x41;</w:t><w:br/></w:p>").unwrap();
        assert_eq!(ev[0], Ev::Open("p".into(), "w".into(), vec![("a".into(), "x&y".into())], false));
        assert_eq!(ev[2], Ev::Text("a<bA".into()));
        assert_eq!(ev[4], Ev::Open("br".into(), "w".into(), vec![], true));
        assert!(scan("<!DOCTYPE x><x/>").is_err());
        assert!(decode("&bogus;").is_err());
    }

    #[test]
    fn reads_a_package_and_refuses_damage() {
        let mut c = std::io::Cursor::new(Vec::new());
        {
            let mut z = zip::ZipWriter::new(&mut c);
            z.start_file("a.xml", zip::write::SimpleFileOptions::default()).unwrap();
            z.write_all(b"<a>hello</a>").unwrap();
            z.finish().unwrap();
        }
        let bytes = c.into_inner();
        assert_eq!(entries(&bytes).unwrap()["a.xml"], b"<a>hello</a>");
        assert_eq!(entries(b"hello").unwrap_err().reason, "archive_malformed");
        let cut = &bytes[..bytes.len() - 30];
        assert!(entries(cut).is_err());
        // A flipped data byte fails the CRC or the inflate.
        let mut flipped = bytes.clone();
        flipped[35] ^= 0xFF;
        assert!(entries(&flipped).is_err());
    }

    #[test]
    fn refuses_a_zip_bomb() {
        let mut c = std::io::Cursor::new(Vec::new());
        {
            let mut z = zip::ZipWriter::new(&mut c);
            let o = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            z.start_file("zeros.xml", o).unwrap();
            z.write_all(&vec![0u8; 4 * 1024 * 1024]).unwrap();
            z.finish().unwrap();
        }
        assert_eq!(entries(&c.into_inner()).unwrap_err().reason, "archive_oversized");
    }
}
