use super::super::workspace::s;
use super::{Output, ToolError, ToolResult, digest_hex};
use aicos_worker_execution::{
    filesystem::{normalized, order},
    pages::{decode, encoded},
};
use serde_json::{Value, json};
fn check(v: bool, error: &str) -> ToolResult<()> {
    if v {
        Ok(())
    } else {
        Err(ToolError::invalid(error))
    }
}
fn n(v: &Value, k: &str) -> u64 {
    v[k].as_u64().unwrap_or(0)
}
fn valid_path(p: &str, dir: &str) -> bool {
    normalized(p, false).is_ok_and(|n| n == p) && (dir == "." || p.starts_with(&format!("{dir}/")))
}
fn position(v: &Value) -> ToolResult<(&str, u64)> {
    Ok((
        v["f"]
            .as_str()
            .ok_or_else(|| ToolError::invalid("invalid search cursor"))?,
        v["o"]
            .as_u64()
            .ok_or_else(|| ToolError::invalid("invalid search position"))?,
    ))
}
pub(super) fn present(v: &Value) -> bool {
    !v.is_null() && v != ""
}
pub(super) fn bounded(a: &Value) -> bool {
    present(&a["cursor"]) || present(&a["maxBytes"])
}
pub(super) fn bound(
    name: &str,
    args: &Value,
    run: &str,
    state: &str,
) -> ToolResult<(String, &'static str, Value, Value)> {
    let dir = name != "workspace_read";
    let path = if dir && !present(&args["path"]) {
        "."
    } else {
        args["path"]
            .as_str()
            .ok_or_else(|| ToolError::input("path must be a string"))?
    };
    let p = normalized(path, dir).map_err(|e| ToolError::input(e.message))?;
    let (prefix, key) = match name {
        "workspace_read" => ("wr1", "p"),
        "workspace_children" => ("wc1", "d"),
        "workspace_search" => ("ws1", "d"),
        _ => ("wl1", "p"),
    };
    let mut bind = json!({"r":run});
    bind[key] = p.clone().into();
    if prefix == "ws1" {
        let lit = args["literal"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 200 && !s.contains('\0'))
            .ok_or_else(|| {
                ToolError::input("literal must be the exact text to search for (1-200 bytes)")
            })?;
        bind["l"] = digest_hex(lit.as_bytes()).into();
    }
    bind["s"] = state.into();
    let from = decode(prefix, &args["cursor"], &bind)
        .map_err(|e| ToolError::input(e.message))?
        .unwrap_or_default();
    if !from.is_null() {
        let valid = match prefix {
            "wr1" => from["o"].is_u64(),
            "ws1" => position(&from).is_ok(),
            _ => from["a"].is_string(),
        };
        if !valid {
            return Err(ToolError::input("invalid cursor"));
        }
    }
    Ok((p, prefix, bind, from))
}
pub(super) fn window(args: &Value) -> ToolResult<Value> {
    let max = if present(&args["maxBytes"]) {
        args["maxBytes"]
            .as_u64()
            .filter(|n| (64..=65536).contains(n))
            .ok_or_else(|| ToolError::input("maxBytes must be a whole number from 64 to 65536"))?
    } else {
        32768
    };
    if !args["revision"].is_null() && !args["revision"].is_boolean() {
        return Err(ToolError::input("revision must be true or false"));
    }
    Ok(
        json!({"cursor":if present(&args["cursor"]){args["cursor"].clone()}else{Value::Null},"maxBytes":max}),
    )
}
pub(super) fn validate(
    name: &str,
    args: &Value,
    r: &Value,
    record: &super::record::Record<'_>,
) -> ToolResult<Output> {
    let run = &record.scope.run_id;
    let state = record.state;
    if state.is_empty() {
        return Err(ToolError::invalid("the working copy is not prepared"));
    }
    let writes = record.writes;
    let private = record.private;
    let revision_offered = super::record::feature(record.offers, "workspace_edit");
    let invalid = ToolError::invalid;
    let (p, prefix, binding, from) =
        bound(name, args, run, state).map_err(|_| invalid("a page for an invalid request"))?;
    let next = decode(prefix, &r["next"], &binding)
        .map_err(|_| invalid("a continuation for another operation"))?
        .unwrap_or_default();
    let complete = next.is_null();
    let after = s(&from, "a");
    let known = |path: &str| writes.iter().rev().find(|w| w["path"] == path);
    let out = match name {
        "workspace_list" => {
            check(
                r["status"] == "listed" && r.get("total").is_some() && r.get("next").is_some(),
                "no completeness or continuation; the private worker is older than this platform",
            )?;
            let files = r["files"].as_array().ok_or_else(|| invalid("no files"))?;
            let mut last = after;
            for f in files {
                let f = f.as_str().unwrap_or_default();
                check(valid_path(f, &p), "a path outside the directory")?;
                check(order(f, last).is_gt(), "paths not sorted or repeated")?;
                last = f;
            }
            check(
                n(r, "total") >= files.len() as u64,
                "more paths returned than the total",
            )?;
            check(
                complete || !files.is_empty() && next["a"] == last,
                "a continuation that does not follow the page",
            )?;
            Output::event(
                json!({"path":p,"files":files,"total":r["total"],"complete":complete,"nextCursor":r["next"]}),
                json!({"count":files.len(),"total":r["total"],"complete":complete}),
            )
        }
        "workspace_read" => {
            check(
                r["status"] == "read_window" && bounded(args),
                "a page for a whole-file read",
            )?;
            check(r["path"] == p, "a different file was read")?;
            let start = n(r, "start");
            let end = n(r, "end");
            let size = n(r, "size");
            let content = s(r, "content");
            let req = window(args).map_err(|_| invalid("a page for an invalid request"))?;
            check(
                start == n(&from, "o"),
                "a page that does not start at the requested position",
            )?;
            check(start <= end && end <= size, "a range outside the file")?;
            check(
                end - start <= n(&req, "maxBytes"),
                "more bytes than the page allows",
            )?;
            check(
                end - start == content.len() as u64,
                "content that does not match its range",
            )?;
            check(
                content.chars().map(encoded).sum::<usize>() <= 98304,
                "content larger than the response allows",
            )?;
            check(end == size || end > start, "a page that does not advance")?;
            check(
                r["complete"] == (end == size) && complete == (end == size),
                "a completion flag that does not match",
            )?;
            check(
                complete || next["o"].as_u64() == Some(end),
                "a continuation that does not follow the page",
            )?;
            let wanted = args["revision"] == true;
            check(
                wanted == r.get("revision").is_some(),
                if wanted {
                    "no revision; the private worker is older than this platform"
                } else {
                    "a revision that was not asked for"
                },
            )?;
            let digest = aicos_workspace::revision(content.as_bytes());
            if wanted {
                check(
                    r["revision"].is_null() == (size > 200000),
                    "no revision for a file an edit may change",
                )?;
                if start == 0 && complete && size <= 200000 {
                    check(
                        r["revision"] == digest,
                        "a revision that does not match the content",
                    )?
                }
            }
            if let Some(f) = known(&p) {
                let text = f["content"]
                    .as_str()
                    .ok_or_else(|| invalid("a page of a file the run deleted"))?;
                check(
                    text.len() as u64 == size
                        && text.as_bytes().get(start as usize..end as usize)
                            == Some(content.as_bytes()),
                    "a page that the run's recorded content of the file does not give",
                )?;
                check(
                    !r["revision"].is_string()
                        || r["revision"] == aicos_workspace::revision(text.as_bytes()),
                    "a revision that is not the run's recorded content of the file",
                )?
            }
            let mut data = json!({"path":p,"content":content,"start":start,"end":end,"size":size,"complete":complete,"nextCursor":r["next"]});
            let mut ev = json!({"path":p,"bytes":end-start,"start":start,"end":end,"size":size,"complete":complete});
            if wanted {
                data["revision"] = r["revision"].clone();
                ev["revision"] = r["revision"].clone()
            } else if revision_offered && start == 0 && complete {
                data["revision"] = digest.into()
            }
            Output::event(data, ev)
        }
        "workspace_children" => {
            check(
                r["status"] == "children" && r["path"] == p,
                "a listing of another directory",
            )?;
            let entries = r["entries"]
                .as_array()
                .ok_or_else(|| invalid("invalid directory entries"))?;
            let mut last = after;
            let mut dirs = 0;
            for e in entries {
                let name = s(e, "name");
                let child = if p == "." {
                    name.to_owned()
                } else {
                    format!("{p}/{name}")
                };
                check(
                    !name.contains('/') && valid_path(&child, &p),
                    "an invalid directory entry",
                )?;
                check(order(name, last).is_gt(), "entries not sorted or repeated")?;
                last = name;
                dirs += usize::from(e["type"] == "directory");
            }
            check(
                complete || !entries.is_empty() && next["a"] == last,
                "a continuation that does not follow the page",
            )?;
            let prefix = if p == "." {
                String::new()
            } else {
                format!("{p}/")
            };
            let mut latest = std::collections::HashMap::new();
            for w in writes {
                latest.insert(s(w, "path"), &w["content"]);
            }
            for (f, v) in latest {
                if v.is_null() {
                    continue;
                }
                let Some(suffix) = f.strip_prefix(&prefix) else {
                    continue;
                };
                let (name, kind) = suffix
                    .split_once('/')
                    .map_or((suffix, "file"), |(n, _)| (n, "directory"));
                if order(name, after).is_gt() && (complete || order(name, last).is_le()) {
                    check(
                        entries
                            .iter()
                            .any(|e| e["name"] == name && e["type"] == kind),
                        "an entry the run's recorded files imply is missing or of another type",
                    )?
                }
            }
            let mut ev =
                json!({"path":p,"entries":entries.len(),"directories":dirs,"complete":complete});
            if private {
                ev["workerPool"] = true.into()
            }
            Output::event(
                json!({"path":p,"entries":entries,"complete":complete,"nextCursor":r["next"]}),
                ev,
            )
        }
        _ => {
            check(
                r["status"] == "searched" && r["path"] == p,
                "a search of another directory",
            )?;
            let matches = r["matches"]
                .as_array()
                .ok_or_else(|| invalid("invalid matches"))?;
            let literal = s(args, "literal");
            let (mut priorfile, mut prioroffset) = if from.is_null() {
                ("", 0)
            } else {
                position(&from)?
            };
            let mut size = 0;
            for (i, m) in matches.iter().enumerate() {
                let file = s(m, "path");
                let at = n(m, "start");
                let excerpt = s(m, "excerpt");
                check(
                    valid_path(file, &p),
                    "a match outside the searched directory",
                )?;
                check(
                    order(file, priorfile).is_gt()
                        || file == priorfile && (at > prioroffset || i == 0 && at == prioroffset),
                    "matches out of order or before the requested position",
                )?;
                check(excerpt.contains(literal), "an excerpt without the literal")?;
                check(
                    excerpt.len() <= 360,
                    "an excerpt longer than a match allows",
                )?;
                size += file
                    .chars()
                    .chain(excerpt.chars())
                    .map(encoded)
                    .sum::<usize>()
                    + at.to_string().len()
                    + 36;
                if let Some(w) = known(file) {
                    let text = w["content"]
                        .as_str()
                        .ok_or_else(|| invalid("a match in a file the run deleted"))?;
                    let start = at as usize;
                    check(
                        text.as_bytes()
                            .get(start..start.saturating_add(literal.len()))
                            == Some(literal.as_bytes()),
                        "a match that the run's recorded content of the file does not hold",
                    )?
                }
                priorfile = file;
                prioroffset = at;
            }
            check(size <= 32768, "matches larger than the response allows")?;
            check(
                n(r, "binaryFiles") <= n(r, "filesScanned"),
                "more binary files than files scanned",
            )?;
            check(
                r["exhaustive"] == complete,
                "the search continuation does not match the exhaustive flag",
            )?;
            if !complete {
                let (f, o) = position(&next)?;
                check(
                    order(f, priorfile).is_gt() || f == priorfile && o >= prioroffset,
                    "a continuation that does not follow the page",
                )?;
                check(
                    !matches.is_empty() || n(r, "filesScanned") > 0,
                    "a page that does not advance",
                )?
            }
            let mut data = json!({"path":p,"matches":matches,"filesScanned":r["filesScanned"],"bytesScanned":r["bytesScanned"],"binaryFiles":r["binaryFiles"],"exhaustive":complete,"nextCursor":r["next"]});
            let mut ev = data.clone();
            ev.as_object_mut().unwrap().shift_remove("nextCursor");
            ev["matches"] = matches.len().into();
            ev["literalSha256"] = aicos_workspace::revision(literal.as_bytes()).into();
            if private {
                ev["workerPool"] = true.into()
            }
            Output::event(data.take(), ev)
        }
    };
    Ok(out)
}
