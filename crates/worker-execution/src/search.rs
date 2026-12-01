use crate::{
    JobError, filesystem as fs,
    filesystem::refused,
    pages::{cursor, decode, encoded, range},
};
use serde_json::{Value, json};
use std::path::Path;
fn continuation(c: u8) -> bool {
    c & 0xc0 == 0x80
}
fn excerpt(win: &[u8], at: usize, len: usize) -> String {
    let mut a = at;
    while a > 0 && at - a < 80 && win[a - 1] != b'\n' {
        a -= 1
    }
    while a < at && continuation(win[a]) {
        a += 1
    }
    let mut e = at + len;
    while e < win.len() && e - at - len < 80 && win[e] != b'\n' {
        e += 1
    }
    let bytes = &win[a..e];
    let text = match std::str::from_utf8(bytes) {
        Ok(s) => Some(s),
        Err(e) if e.error_len().is_none() => std::str::from_utf8(&bytes[..e.valid_up_to()]).ok(),
        Err(_) => None,
    };
    text.unwrap_or_else(|| std::str::from_utf8(&win[at..at + len]).unwrap())
        .into()
}
pub fn page(root: &Path, a: &Value, run: &str, state: &str) -> Result<Value, JobError> {
    let literal = a["literal"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| refused("literal must be the exact text to search for (not empty)"))?;
    if literal.contains('\0') || literal.len() > 200 {
        return Err(refused(
            "literal must be at most 200 bytes of text without NUL characters",
        ));
    }
    let dir = fs::normalized(
        a["path"].as_str().filter(|x| !x.is_empty()).unwrap_or("."),
        true,
    )?;
    let mut bind =
        json!({"r":run,"d":dir,"l":&aicos_workspace::revision(literal.as_bytes())[7..],"s":state});
    let from = decode("ws1", &a["cursor"], &bind)?;
    let resume = from
        .as_ref()
        .map(|v| {
            v["f"]
                .as_str()
                .zip(v["o"].as_u64())
                .ok_or_else(|| refused("invalid search cursor"))
        })
        .transpose()?;
    let mut matches = Vec::new();
    let mut scanned = 0usize;
    let mut opened = 0;
    let mut binary = 0;
    let mut used = 0;
    let mut next = None;
    'files: for file in fs::files(root, &dir, 50000)? {
        let mut pos = 0;
        if let Some((f, o)) = resume {
            match fs::order(&file, f) {
                std::cmp::Ordering::Less => continue,
                std::cmp::Ordering::Equal => pos = o,
                _ => {}
            }
        }
        if opened >= 2000 {
            next = Some((file, pos));
            break;
        }
        opened += 1;
        let mut f = fs::open(root, &file)?;
        let size = f.metadata()?.len();
        let mut first = true;
        while pos < size {
            let budget = 4_000_000 - scanned;
            if budget < 4 {
                next = Some((file, pos));
                break 'files;
            }
            let n = 65536.min(budget);
            let start = pos.saturating_sub(80);
            let base = (pos - start) as usize;
            let win = range(&mut f, start, base + n + literal.len() - 1 + 80)?;
            if win.len() <= base {
                break;
            }
            let fresh = &win[base..(base + n).min(win.len())];
            let eof = pos + fresh.len() as u64 >= size;
            let mut lead = 0;
            if first && pos > 0 {
                while lead < fresh.len().min(3) && continuation(fresh[lead]) {
                    lead += 1
                }
            }
            first = false;
            let end = match std::str::from_utf8(&fresh[lead..]) {
                Ok(_) => fresh.len(),
                Err(e) if !eof && e.error_len().is_none() => lead + e.valid_up_to(),
                Err(_) => {
                    binary += 1;
                    break;
                }
            };
            if end == 0 || fresh[lead..end].contains(&0) {
                binary += 1;
                break;
            }
            let finder = memchr::memmem::Finder::new(literal.as_bytes());
            let mut offset = 0;
            while let Some(relative) = finder.find(&win[base + offset..]) {
                let off = relative + offset;
                offset = off + 1;
                if off >= end {
                    break;
                }
                let at = pos + off as u64;
                let excerpt = excerpt(&win, base + off, literal.len());
                let amount = file.chars().map(encoded).sum::<usize>()
                    + excerpt.chars().map(encoded).sum::<usize>()
                    + at.to_string().len()
                    + 36;
                if used + amount > 32768 {
                    scanned += off;
                    next = Some((file, at));
                    break 'files;
                }
                used += amount;
                matches.push(json!({"path":file,"start":at,"excerpt":excerpt}));
                if matches.len() == 50 {
                    scanned += off + 1;
                    next = Some((file, at + 1));
                    break 'files;
                }
            }
            scanned += end;
            pos += end as u64;
        }
    }
    let exhaustive = next.is_none();
    let c = next.map(|(f, o)| {
        bind["f"] = f.into();
        bind["o"] = o.into();
        cursor("ws1", bind)
    });
    Ok(
        json!({"status":"searched","path":dir,"matches":matches,"filesScanned":opened,"bytesScanned":scanned,"binaryFiles":binary,"exhaustive":exhaustive,"next":c}),
    )
}
