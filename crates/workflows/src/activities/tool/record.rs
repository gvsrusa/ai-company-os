use super::super::{Tx, workspace::s};
use super::{Output, ToolError, ToolResult, artifact, pages};
use aicos_api_core::envelope::WorkEnvelope;
use aicos_worker_execution::filesystem;
use serde_json::{Value, json};
use std::sync::LazyLock;
pub(super) static SCHEMA: LazyLock<jsonschema::Validator> = LazyLock::new(|| {
    jsonschema::options()
        .build(&serde_json::from_str(include_str!("../../../contracts/workspace.json")).unwrap())
        .expect("private tool result contract")
});

pub(super) fn feature(offers: &Value, key: &str) -> bool {
    ["offeredTools", "offeredFeatures"].into_iter().any(|k| {
        offers[k]
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v == key))
    })
}
fn require(v: bool, msg: &str) -> ToolResult<()> {
    if v {
        Ok(())
    } else {
        Err(ToolError::invalid(msg))
    }
}
pub(super) struct Record<'a> {
    pub scope: &'a WorkEnvelope,
    pub company: &'a str,
    pub state: &'a str,
    pub offers: &'a Value,
    pub writes: &'a [Value],
    pub profile: &'a Value,
    pub private: bool,
}
impl Record<'_> {
    pub(super) async fn apply(
        &self,
        tx: &mut Tx,
        name: &str,
        a: &Value,
        r: &Value,
    ) -> ToolResult<Output> {
        let invalid = ToolError::invalid;
        if !SCHEMA.is_valid(r) {
            return Err(invalid("malformed workspace result"));
        }
        let status = s(r, "status");
        let path = s(r, "path");
        let rel =
            || filesystem::normalized(s(a, "path"), false).map_err(|_| invalid("an invalid path"));
        let known = |p: &str| {
            self.writes
                .iter()
                .rev()
                .find(|w| w["path"] == p)
                .map(|w| &w["content"])
        };
        let edit = feature(self.offers, "workspace_edit");
        let guarded = feature(self.offers, "write_precondition");
        match (name, status) {
            (_, "lost") => Err(invalid("the working copy was lost")),
            ("run_tests", "unsupported") => Err(ToolError::input(format!(
                "this private worker does not offer the {} test runner of the repository's test profile",
                s(r, "runner")
            ))),
            (_, "error") => Err(ToolError::input(s(r, "message"))),
            ("workspace_read", "read") => {
                require(!pages::bounded(a), "a whole-file read for a paged request")?;
                require(path == s(a, "path"), "a different file was read")?;
                let content = s(r, "content");
                if let Some(v) = known(&rel()?) {
                    require(!v.is_null(), "a read of a file the run deleted")?;
                    require(
                        v == content,
                        "a read that the run's recorded content of the file does not give",
                    )?;
                }
                let mut data = json!({"path":path,"content":content});
                if edit {
                    data["revision"] = aicos_workspace::revision(content.as_bytes()).into()
                }
                Ok(Output::event(
                    data,
                    json!({"path":path,"bytes":content.len()}),
                ))
            }
            ("workspace_list", "listed")
            | ("workspace_read", "read_window")
            | ("workspace_children", "children")
            | ("workspace_search", "searched") => pages::validate(name, a, r, self),
            ("workspace_write", "written") | ("workspace_edit", "edited") => {
                let p = rel()?;
                require(path == p, "a different file was written")?;
                let is_edit = name == "workspace_edit";
                let content = (if is_edit {
                    &r["content"]
                } else {
                    &a["content"]
                })
                .as_str()
                .ok_or_else(|| invalid("a different file was written"))?;
                let digest = aicos_workspace::revision(content.as_bytes());
                require(content.len() <= 200000, "content over the write limit")?;
                if is_edit {
                    require(
                        r["sha256"] == digest,
                        "content that does not match its digest",
                    )?;
                    let old = a["oldText"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| invalid("an edit for an invalid request"))?;
                    let new = a["newText"]
                        .as_str()
                        .ok_or_else(|| invalid("an edit for an invalid request"))?;
                    require(
                        old != new && content.contains(new),
                        "content without the replacement",
                    )?;
                    if let Some(v) = known(path) {
                        let prev = v.as_str().ok_or_else(|| {
                            invalid(
                                "an edit that the run's recorded content of the file does not give",
                            )
                        })?;
                        let req = aicos_workspace::Edit {
                            revision: s(a, "revision"),
                            old_text: old,
                            new_text: new,
                            start: a["start"].as_f64(),
                        };
                        require(
                            aicos_workspace::edit(prev.as_bytes(), req, 200000., None)
                                .is_ok_and(|e| e.content == content),
                            "an edit that the run's recorded content of the file does not give",
                        )?
                    }
                } else if guarded {
                    let g = super::request::guard(a).map_err(|_| {
                        invalid("a write whose precondition the run's records refuse")
                    })?;
                    if let Some(v) = known(path) {
                        let agree = super::request::holds(&g, v, path).is_ok();
                        require(agree, "a write whose precondition the run's records refuse")?
                    }
                }
                let art = artifact(
                    tx,
                    self.scope,
                    self.company,
                    "file_content",
                    "text/plain; charset=utf-8",
                    content,
                )
                .await?;
                let mut ev = json!({"path":p,"artifactId":art["id"],"sha256":digest});
                if self.private {
                    ev["workerPool"] = true.into()
                }
                let mut data = if is_edit {
                    ev["bytes"] = content.len().into();
                    ev["revision"] = a["revision"].clone();
                    json!({"edited":p,"sha256":digest,"bytes":content.len()})
                } else {
                    json!({"written":p,"sha256":digest})
                };
                if !is_edit && guarded {
                    data["revision"] = digest.into();
                    if let Some(v) = r.get("created") {
                        data["created"] = v.clone()
                    }
                    if a["revision"].is_string() {
                        ev["precondition"] = "revision".into();
                        ev["replaced"] = a["revision"].clone()
                    } else {
                        ev["precondition"] = "absent".into()
                    }
                }
                Ok(Output::event(data, ev))
            }
            ("workspace_delete", "deleted") => {
                let p = rel()?;
                let revision = s(a, "revision");
                require(path == p, "a different file was deleted")?;
                require(
                    r["previous"] == revision,
                    "a deletion from another revision",
                )?;
                require(
                    feature(self.offers, "workspace_delete"),
                    "a deletion on a run that does not offer it",
                )?;
                if let Some(v) = known(path) {
                    require(
                        v.as_str()
                            .is_some_and(|t| aicos_workspace::revision(t.as_bytes()) == revision),
                        "a deletion that the run's records refuse",
                    )?
                }
                let mut ev = json!({"path":p,"deleted":true,"previous":revision});
                if self.private {
                    ev["workerPool"] = true.into()
                }
                Ok(Output::event(json!({"deleted":p,"revision":revision}), ev))
            }
            ("run_tests", "tested") => {
                let result = &r["sandbox"];
                let runner = s(self.profile, "runner");
                let node = runner != "python_unittest";
                let cmd = if node {
                    "node --test --test-reporter=tap"
                } else {
                    "python -m unittest discover -v"
                };
                let log = format!(
                    "$ {cmd}\n# exit {}{} after {} ms\n\n{}\n{}",
                    result["exitCode"],
                    if result["timedOut"] == true {
                        " (timed out)"
                    } else {
                        ""
                    },
                    result["durationMs"],
                    s(result, "stdout"),
                    s(result, "stderr")
                );
                let art = artifact(
                    tx,
                    self.scope,
                    self.company,
                    "test_log",
                    "text/plain; charset=utf-8",
                    &log,
                )
                .await?;
                use aicos_sandbox::report::{Output as Sandbox, Runner, classify};
                let report = serde_json::to_value(classify(
                    if node { Runner::Node } else { Runner::Python },
                    Some(Sandbox {
                        stdout: s(result, "stdout"),
                        stderr: s(result, "stderr"),
                        success: result["exitCode"] == 0,
                        timed_out: result["timedOut"] == true,
                    }),
                ))
                .unwrap();
                let tail = log
                    .chars()
                    .rev()
                    .take(4000)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<String>();
                let mut ev = json!({"exitCode":result["exitCode"],"outcome":report["outcome"],"artifactId":art["id"]});
                if self.private {
                    ev["workerPool"] = true.into()
                }
                Ok(Output::event(
                    json!({"command":cmd,"outcome":report["outcome"],"tests":report["tests"],"exitCode":result["exitCode"],"timedOut":result["timedOut"],"outputTail":tail}),
                    ev,
                ))
            }
            _ => Err(ToolError::invalid(format!(
                "unexpected {status} result for this tool"
            ))),
        }
    }
}
