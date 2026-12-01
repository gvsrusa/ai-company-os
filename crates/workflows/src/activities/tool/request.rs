use super::super::{Tx, workspace::s};
use super::record::Record;
use super::{ToolError, ToolResult, pages, record::feature};
use aicos_worker_execution::{filesystem, state};
use serde_json::{Value, json};
pub(super) fn valid_digest(s: &str) -> bool {
    s.strip_prefix("sha256:")
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|c| b"0123456789abcdef".contains(&c)))
}
pub(super) fn guard(a: &Value) -> ToolResult<Value> {
    let absent = &a["ifAbsent"];
    let rev = &a["revision"];
    if !absent.is_null() && !absent.is_boolean() {
        return Err(ToolError::input(
            "ifAbsent must be true or false; nothing was written",
        ));
    }
    if absent == true && !rev.is_null() {
        return Err(ToolError::input(
            "set either ifAbsent (create a new file) or revision (replace that revision), not both; nothing was written",
        ));
    }
    if absent == true || a.get("ifAbsent").is_none() && rev.is_null() {
        return Ok(json!({"ifAbsent":true}));
    }
    if rev.is_null() {
        return Err(ToolError::input(
            "to replace an existing file, set revision to the revision of the file you read; without it a write only creates a new file; nothing was written",
        ));
    }
    if !rev.as_str().is_some_and(valid_digest) {
        return Err(ToolError::input(
            "revision must be the file revision sha256:<64 lowercase hex characters> from workspace_read or from the last workspace_write or workspace_edit of the file; nothing was written",
        ));
    }
    Ok(json!({"revision":rev}))
}
pub(super) fn holds(g: &Value, v: &Value, path: &str) -> ToolResult<()> {
    let d = state::digest(v);
    match (g["ifAbsent"] == true, d) {
        (true, Some(d)) => Err(ToolError::input(format!(
            "{path} already exists (file exists; its revision is {d}); nothing was written. Read it and replace it with revision set to the revision you read, or change it with workspace_edit"
        ))),
        (false, None) => Err(ToolError::input(format!(
            "there is no file at {path} to replace (no such file); nothing was written. Create it with ifAbsent set to true"
        ))),
        (false, Some(d)) if g["revision"] != d => Err(ToolError::input(format!(
            "the file changed since revision {}… (its revision is now {d}); nothing was written. Read the file again and write it from its current content",
            s(g, "revision").chars().take(19).collect::<String>()
        ))),
        _ => Ok(()),
    }
}
fn final_files(writes: &[Value]) -> Vec<Value> {
    let mut m = serde_json::Map::new();
    for w in writes {
        m.insert(s(w, "path").to_owned(), w["content"].clone());
    }
    m.into_iter()
        .map(|(p, c)| json!({"path":p,"content":c}))
        .collect()
}
fn compact(repo: &Value, prepared: &Value, writes: &[Value], mut d: Value) -> usize {
    let files = final_files(writes);
    let mut state = state::initial(s(prepared, "baseSha"));
    let history = writes
        .iter()
        .map(|w| {
            let sha = state::digest(&w["content"]);
            state = state::next(&state, s(w, "path"), sha.as_deref());
            json!({"path":w["path"],"sha256":sha})
        })
        .collect::<Vec<_>>();
    let known = files
        .iter()
        .map(|w| json!({"path":w["path"],"sha256":state::digest(&w["content"])}))
        .collect::<Vec<_>>();
    d["repo"] = repo.clone();
    d["workspaceState"] = json!(format!("sha256:{}", "0".repeat(64)));
    d["recovery"] = json!({"baseSha":prepared["baseSha"],"tarballSha256":prepared["tarballSha256"],"files":files,"manifest":{"v":1,"baseSha":prepared["baseSha"],"state":state,"history":history,"files":known},"operation":{"seq":999999999}});
    d.to_string().len()
}
pub(super) async fn build(
    tx: &mut Tx,
    record: &Record<'_>,
    run: &Value,
    prepared: &Value,
    name: &str,
    args: &Value,
    repo: Value,
) -> ToolResult<Value> {
    let scope = record.scope;
    let state = record.state;
    let offers = record.offers;
    let writes = record.writes;
    let profile = record.profile;
    let private = record.private;
    let mut d = json!({"repo":repo,"name":name,"arguments":args,"workspaceState":state});
    let err = |e: aicos_worker_execution::JobError| ToolError::input(e.message);
    if name == "run_tests" {
        d["testProfile"] = profile.clone();
        return Ok(d);
    }
    if ["workspace_search", "workspace_children", "workspace_list"].contains(&name)
        || name == "workspace_read" && pages::bounded(args)
    {
        pages::bound(name, args, &scope.run_id, state)?;
    }
    if name == "workspace_read" && pages::bounded(args) {
        d["readWindow"] = pages::window(args)?;
        if args["revision"] == true {
            if !feature(offers, "read_revision") {
                return Err(ToolError::input(
                    "revision with a page is not offered on this run; read the whole file (without maxBytes and cursor) for its revision",
                ));
            }
            d["readRevision"] = true.into()
        }
    }
    if !["workspace_write", "workspace_edit", "workspace_delete"].contains(&name) {
        return Ok(d);
    }
    let p = filesystem::normalized(s(args, "path"), false).map_err(err)?;
    let known = writes.iter().rev().find(|w| w["path"] == p);
    if name == "workspace_write" && feature(offers, "write_precondition") {
        d["writeGuard"] = guard(args)?;
        if let Some(w) = known {
            holds(&d["writeGuard"], &w["content"], &p)?
        }
    }
    let delete = name == "workspace_delete";
    let edit = name == "workspace_edit";
    if delete {
        let rev = s(args, "revision");
        if !valid_digest(rev) {
            return Err(ToolError::input(
                "revision must be the file revision sha256:<64 lowercase hex characters> from workspace_read or from the last workspace_write or workspace_edit of the file; nothing was deleted",
            ));
        }
        if let Some(w) = known {
            let cur = state::digest(&w["content"]).ok_or_else(|| {
                ToolError::input(format!(
                    "there is no file at {p} to delete (no such file); nothing was deleted"
                ))
            })?;
            if cur != rev {
                return Err(ToolError::input(format!(
                    "the file changed since revision {}… (its revision is now {cur}); nothing was deleted. Read the file again and decide whether to delete it",
                    &rev[..19]
                )));
            }
        }
    }
    const LIMIT: usize = 1048576;
    if edit {
        d["edit"] = json!({"maxSerializedBytes":if private{LIMIT}else{usize::MAX/2}})
    }
    if !private {
        return Ok(d);
    }
    let value = if edit {
        json!("")
    } else if delete {
        Value::Null
    } else {
        args["content"].clone()
    };
    if !delete && !value.is_string() {
        return Ok(d);
    }
    let mut after = writes.to_vec();
    after.push(json!({"path":p,"content":value}));
    let files = final_files(&after);
    let operation = if delete {
        "deletion"
    } else if edit {
        "edit"
    } else {
        "write"
    };
    if files.len() > 1000 || after.len() > 1000 {
        return Err(ToolError::input(format!(
            "this {operation} exceeds the private working copy limit of 1000 recorded operations or changed paths; nothing was changed"
        )));
    }
    let compact_enabled = feature(offers, "compact_recovery");
    let rebuild = if compact_enabled && !delete {
        compact(&repo, prepared, writes, d.clone()).max(compact(
            &repo,
            prepared,
            &after,
            json!({"name":"run_tests","arguments":{},"testProfile":profile}),
        ))
    } else {
        json!({"repo":repo,"baseSha":prepared["baseSha"],"writes":after,"continuation":null})
            .to_string()
            .len()
    };
    if delete {
        if !compact_enabled && rebuild > LIMIT {
            return Err(ToolError::input(format!(
                "this deletion would make the run's recorded write history more than the {LIMIT}-byte limit for rebuilding the private working copy; nothing was deleted. Finish with the changes already made."
            )));
        }
        return Ok(d);
    }
    let title = if let Some(t) = run["brief_snapshot"]["title"].as_str() {
        t.to_owned()
    } else {
        sqlx::query_scalar::<_, String>("SELECT title FROM tasks WHERE id=$1::text::uuid")
            .bind(s(run, "task_id"))
            .fetch_one(&mut **tx)
            .await?
    };
    let branch = prepared["branch"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| format!("aicos/run-{}", &scope.run_id[..8]));
    let c = &prepared["continuation"];
    let mut publication = json!({"repo":repo,"baseSha":prepared["baseSha"],"defaultBranch":prepared["defaultBranch"],"branch":branch,"paths":files.iter().map(|w|&w["path"]).collect::<Vec<_>>(),"files":files,"taskTitle":title.chars().take(300).collect::<String>(),"testProfile":profile,"continuation":if c.is_object(){json!({"number":c["number"],"headSha":c["headSha"]})}else{Value::Null}});
    if run["test_repair"] == true {
        let repaired:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM run_events WHERE run_id=$1::text::uuid AND type='TEST_REPAIR_REQUESTED')").bind(&scope.run_id).fetch_one(&mut **tx).await?;
        if !repaired {
            publication["repair"] = true.into()
        }
    }
    if run["publish_only_if_green"] == true {
        publication["onlyIfGreen"] = true.into()
    }
    if run["repository_change_required"] == true {
        publication["requireChange"] = true.into()
    }
    let size = publication.to_string().len();
    if edit {
        let measured = size.max(rebuild);
        if measured > LIMIT {
            return Err(ToolError::input(format!(
                "the run's recorded write history is already {rebuild} bytes and its publication {size} bytes, at the private worker job limit of {LIMIT} bytes; nothing was changed. Finish with the changes already written."
            )));
        }
        d["edit"]["maxSerializedBytes"] = (LIMIT - measured + 2).min(LIMIT).into();
    } else if size > LIMIT {
        return Err(ToolError::input(format!(
            "this write would make the run's publication {size} bytes, more than the private worker job limit of {LIMIT} bytes (it carries the latest content of every changed file, JSON-escaped, with paths and metadata); nothing was written. Make the change smaller by {} bytes or more (write less content or fewer files) and try again.",
            size - LIMIT
        )));
    } else if rebuild > LIMIT {
        return Err(ToolError::input(format!(
            "this write would make the recorded write history {rebuild} bytes, more than the {LIMIT}-byte limit for rebuilding the private working copy; nothing was written."
        )));
    }
    Ok(d)
}
