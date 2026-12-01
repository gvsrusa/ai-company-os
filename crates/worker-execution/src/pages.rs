use crate::{JobError, filesystem as fs, filesystem::refused};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use std::{
    io::{Read, Seek, SeekFrom},
    path::Path,
};
pub(crate) fn cursor(prefix: &str, data: Value) -> Value {
    format!("{prefix}:{}", URL_SAFE_NO_PAD.encode(data.to_string())).into()
}
pub fn decode(
    prefix: &str,
    input: &Value,
    binding: &Value,
) -> Result<Option<Value>, JobError> {
    if input.is_null() || input == "" {
        return Ok(None);
    }
    let invalid =
        || refused("the cursor does not belong to this operation; start again without a cursor");
    let s = input
        .as_str()
        .and_then(|s| s.strip_prefix(prefix))
        .and_then(|s| s.strip_prefix(':'))
        .filter(|s| !s.is_empty() && s.len() <= 2000)
        .ok_or_else(invalid)?;
    let v: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(s).map_err(|_| invalid())?)
        .map_err(|_| invalid())?;
    if binding.as_object().unwrap().iter().any(|(k, x)| v[k] != *x) {
        return Err(invalid());
    }
    Ok(Some(v))
}
pub fn encoded(c: char) -> usize {
    match c {
        '\n' | '\r' | '\t' | '\u{0008}' | '\u{000c}' | '"' | '\\' => 2,
        '<' | '>' | '&' => 6,
        c if c < ' ' => 6,
        c => c.len_utf8(),
    }
}
pub fn list(
    root: &Path,
    a: &Value,
    run: &str,
    state: Option<&str>,
    children: bool,
) -> Result<Value, JobError> {
    let p = fs::normalized(
        a["path"].as_str().filter(|p| !p.is_empty()).unwrap_or("."),
        true,
    )?;
    let prefix = if children { "wc1" } else { "wl1" };
    let mut binding = json!({"r":run});
    binding[if children { "d" } else { "p" }] = json!(p);
    binding["s"] = json!(state);
    let decoded = decode(prefix, &a["cursor"], &binding)?;
    let after = decoded
        .as_ref()
        .map(|v| v["a"].as_str().ok_or_else(|| refused("invalid cursor")))
        .transpose()?
        .unwrap_or("");
    if children {
        let mut entries: Vec<(String, &str)> = Vec::new();
        let mut more = false;
        for item in std::fs::read_dir(fs::path(root, &p, true)?)? {
            let item = item?;
            let Ok(name) = item.file_name().into_string() else {
                continue;
            };
            let ty = item.file_type()?;
            if !ty.is_dir() && !ty.is_file() || fs::order(&name, after).is_le() {
                continue;
            }
            if name.encode_utf16().count() > 255
                || fs::normalized(
                    &if p == "." {
                        name.clone()
                    } else {
                        format!("{p}/{name}")
                    },
                    false,
                )
                .is_err()
            {
                continue;
            }
            let at = entries.partition_point(|(k, _)| fs::order(k, &name).is_lt());
            if at < 500 {
                entries.insert(at, (name, if ty.is_dir() { "directory" } else { "file" }));
            }
            if entries.len() > 500 {
                entries.pop();
                more = true
            } else if at >= 500 {
                more = true
            }
        }
        let next = if more {
            binding["a"] = json!(entries.last().unwrap().0);
            cursor(prefix, binding)
        } else {
            Value::Null
        };
        return Ok(
            json!({"status":"children","path":p,"entries":entries.into_iter().map(|(name,ty)|json!({"name":name,"type":ty})).collect::<Vec<_>>(),"next":next}),
        );
    }
    let all = fs::files(root, &p, 50000)?;
    let start = all.partition_point(|s| fs::order(s, after).is_le());
    let end = (start + 500).min(all.len());
    let mut out = json!({"status":"listed","files":&all[start..end]});
    if state.is_some() {
        out["total"] = all.len().into();
        out["next"] = if end < all.len() {
            binding["a"] = json!(&all[end - 1]);
            cursor(prefix, binding)
        } else {
            Value::Null
        }
    }
    Ok(out)
}
pub(crate) fn range(f: &mut std::fs::File, offset: u64, n: usize) -> Result<Vec<u8>, JobError> {
    f.seek(SeekFrom::Start(offset))?;
    let mut out = Vec::with_capacity(n);
    f.take(n as u64).read_to_end(&mut out)?;
    Ok(out)
}
pub fn read(
    root: &Path,
    p: &str,
    run: &str,
    state: &str,
    req: &Value,
    want_revision: bool,
) -> Result<Value, JobError> {
    let p = fs::normalized(p, false)?;
    let mut binding = json!({"r":run,"p":p,"s":state});
    let start = decode("wr1", &req["cursor"], &binding)?
        .map(|v| {
            v["o"]
                .as_u64()
                .ok_or_else(|| refused("invalid read offset"))
        })
        .transpose()?
        .unwrap_or(0);
    let mut f = fs::open(root, &p)?;
    let size = f.metadata()?.len();
    if start > size {
        return Err(refused(
            "the requested position is past the end of the file",
        ));
    }
    let n = req["maxBytes"].as_u64().unwrap_or(32768).clamp(64, 65536) as usize;
    let (data, digest) = if want_revision && size <= 200000 {
        let all = range(&mut f, 0, 200000)?;
        let s = start as usize;
        if s > all.len() {
            return Err(refused("the file changed while being read"));
        }
        (
            all[s..(s + n).min(all.len())].to_vec(),
            Some(aicos_workspace::revision(&all)),
        )
    } else {
        (range(&mut f, start, n)?, None)
    };
    let binary = |at: u64| {
        refused(format!(
            "the file is not UTF-8 text (binary content near byte {at}); workspace_read returns text only"
        ))
    };
    let text = match std::str::from_utf8(&data) {
        Ok(t) => t,
        Err(e) if e.error_len().is_none() && start + (data.len() as u64) < size => {
            std::str::from_utf8(&data[..e.valid_up_to()]).unwrap()
        }
        Err(_) => return Err(binary(start)),
    };
    if let Some(n) = text.find('\0') {
        return Err(binary(start + n as u64));
    }
    let mut len = 0;
    let content: String = text
        .chars()
        .take_while(|&c| {
            len += encoded(c);
            len <= 98304
        })
        .collect();
    let end = start + content.len() as u64;
    let complete = end >= size;
    if end == start && !complete {
        return Err(refused("the read did not advance"));
    }
    binding["o"] = end.into();
    let mut out = json!({"status":"read_window","path":p,"content":content,"start":start,"end":end,"size":size,"complete":complete,"next":if complete{Value::Null}else{cursor("wr1",binding)}});
    if want_revision {
        out["revision"] = json!(digest)
    }
    Ok(out)
}
