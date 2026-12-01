use crate::{JobError, filesystem as fs, filesystem::refused, pages, search, state};
use serde_json::{Value, json};
use std::path::Path;
pub fn run(dir: &Path, input: &Value) -> Result<Value, JobError> {
    let args = &input["arguments"];
    let run = input["repo"]["runId"].as_str().unwrap_or_default();
    let state = input["workspaceState"].as_str();
    let committed = || state.ok_or_else(|| refused("this operation needs the committed state"));
    let rel = args["path"].as_str().unwrap_or_default();
    let name = input["name"].as_str().unwrap_or_default();
    match name {
        "workspace_list" => pages::list(dir, args, run, state, false),
        "workspace_children" => pages::list(dir, args, run, Some(committed()?), true),
        "workspace_search" => search::page(dir, args, run, committed()?),
        "workspace_read" if input["readWindow"].is_object() => pages::read(
            dir,
            rel,
            run,
            committed()?,
            &input["readWindow"],
            input["readRevision"] == true,
        ),
        "workspace_read" => Ok(
            json!({"status":"read","path":rel,"content":String::from_utf8_lossy(&fs::read(dir,rel)?)}),
        ),
        "workspace_write" | "workspace_delete" | "workspace_edit" => {
            let p = fs::normalized(rel, false)?;
            let delete = name == "workspace_delete";
            let guard = &input["writeGuard"];
            let prior = fs::revision(dir, &p, delete)?;
            let (value, out) = match name {
                "workspace_write" => {
                    let v = &args["content"];
                    if !v.is_string() {
                        return Err(refused("content must be text"));
                    }
                    if v.as_str().unwrap().len() > 200000 {
                        return Err(refused("content is too large"));
                    }
                    let mut out = json!({"status":"written","path":p});
                    if guard.is_object() {
                        committed()?;
                        if guard["ifAbsent"] == true {
                            if let Some(d) = prior {
                                return Err(refused(format!(
                                    "{p} already exists (file exists; its revision is {d}); nothing was written. Read it and replace it with revision set to the revision you read, or change it with workspace_edit"
                                )));
                            }
                        } else if prior.as_deref() != guard["revision"].as_str() || prior.is_none()
                        {
                            return Err(refused(if prior.is_none() {
                                format!(
                                    "there is no file at {p} to replace (no such file); nothing was written. Create it with ifAbsent set to true"
                                )
                            } else {
                                format!(
                                    "the file changed since revision {}… (its revision is now {}); nothing was written. Read the file again and write it from its current content",
                                    guard["revision"]
                                        .as_str()
                                        .unwrap_or_default()
                                        .chars()
                                        .take(19)
                                        .collect::<String>(),
                                    prior.as_deref().unwrap()
                                )
                            }));
                        }
                        out["created"] = prior.is_none().into();
                    }
                    (v.clone(), out)
                }
                "workspace_delete" => {
                    committed()?;
                    let prior = prior.ok_or_else(|| {
                        refused(format!(
                            "there is no file at {p} to delete (no such file); nothing was deleted"
                        ))
                    })?;
                    if args["revision"] != prior {
                        return Err(refused(format!(
                            "the file changed since revision {}… (its revision is now {prior}); nothing was deleted. Read the file again and decide whether to delete it",
                            args["revision"]
                                .as_str()
                                .unwrap_or_default()
                                .chars()
                                .take(19)
                                .collect::<String>()
                        )));
                    }
                    (
                        Value::Null,
                        json!({"status":"deleted","path":p,"previous":prior}),
                    )
                }
                _ => {
                    committed()?;
                    let max = input["edit"]["maxSerializedBytes"]
                        .as_f64()
                        .ok_or_else(|| {
                            refused("an edit needs the committed state and its bound")
                        })?;
                    let old = args["oldText"].as_str().ok_or_else(|| {
                        refused("oldText must be the exact existing text to replace")
                    })?;
                    let new = args["newText"]
                        .as_str()
                        .ok_or_else(|| refused("newText must be text"))?;
                    if old == new {
                        return Err(refused(
                            "newText is the same as oldText; nothing would change",
                        ));
                    }
                    let edit = aicos_workspace::Edit {
                        revision: args["revision"].as_str().unwrap_or_default(),
                        old_text: old,
                        new_text: new,
                        start: args["start"].as_f64(),
                    };
                    let changed =
                        aicos_workspace::edit(&fs::read(dir, &p)?, edit, 200000.0, Some(max))
                            .map_err(refused)?;
                    (
                        json!(changed.content),
                        json!({"status":"edited","path":p,"content":changed.content,"sha256":changed.sha256}),
                    )
                }
            };
            if let Some(s) = state {
                state::pending(dir, s, &p, &value)?
            }
            fs::apply(dir, &p, &value)?;
            Ok(out)
        }
        _ => Err(JobError::invalid("unknown workspace operation")),
    }
}
