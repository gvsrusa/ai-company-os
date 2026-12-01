use crate::{
    Executor, JobError, filesystem as fs, publication, repository::Repository, state,
    worktree::sandbox,
};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path};
use tokio_util::sync::CancellationToken;

fn outcome_text(outcome: &str) -> &str {
    match outcome {
        "failed" => "failed",
        "no_tests" => "no tests ran",
        "all_skipped" => "no test passed: every test was skipped, TODO or an expected failure",
        "unreadable_report" => "the runner's summary was missing, incomplete or inconsistent",
        "missing_dependencies" => "dependencies missing from the sandbox image",
        "timed_out" => "timed out",
        "unsupported_runner" => "the worker does not support this test runner",
        _ => "passed",
    }
}
fn count_text(r: &Value) -> String {
    let Some(t) = r["tests"].as_u64() else {
        return "no complete test summary reported".into();
    };
    let mut parts = Vec::new();
    for (key, name) in [
        ("passing", "passed"),
        ("skipped", "skipped"),
        ("todo", "TODO"),
        (
            "expectedFailures",
            if r["expectedFailures"] == 1 {
                "expected failure"
            } else {
                "expected failures"
            },
        ),
        ("failed", "failed"),
    ] {
        if let Some(n) = r[key].as_u64().filter(|n| *n > 0) {
            parts.push(format!("{n} {name}"))
        }
    }
    format!(
        "{t} test{}{}",
        if t == 1 { "" } else { "s" },
        if parts.is_empty() {
            String::new()
        } else {
            format!(": {}", parts.join(", "))
        }
    )
}
fn message(
    input: &Value,
    files: &[Value],
    deleted: &[Value],
    r: &Value,
    result: &Value,
) -> (String, Value) {
    let run = input["repo"]["runId"].as_str().unwrap();
    let task = input["taskTitle"].as_str().unwrap();
    let runner = input["testProfile"]["runner"].as_str().unwrap();
    let command = if runner == "node_test" {
        "node --test --test-reporter=tap"
    } else {
        "python -m unittest discover -v"
    };
    let outcome = r["outcome"].as_str().unwrap();
    let passed = outcome == "passed";
    let suffix = match outcome {
        "failed" => "tests failing",
        "all_skipped" => "all tests skipped",
        "unreadable_report" => "test report unreadable",
        s => outcome_text(s),
    };
    let title = format!(
        "[AI] {}{}",
        task.chars().take(200).collect::<String>(),
        if passed {
            String::new()
        } else {
            format!(" ({suffix})")
        }
    );
    let log = if result.is_null() {
        format!("$ {command}\n# not run: this worker does not offer the {runner} test runner\n")
    } else {
        format!(
            "$ {command}\n# exit {}{} after {} ms\n\n{}\n{}",
            result["exitCode"],
            if result["timedOut"] == true {
                " (timed out)"
            } else {
                ""
            },
            result["durationMs"],
            result["stdout"].as_str().unwrap_or_default(),
            result["stderr"].as_str().unwrap_or_default()
        )
    };
    let count = count_text(r);
    let description = if passed {
        format!("passed ({count})")
    } else {
        format!(
            "{} ({})",
            outcome_text(outcome),
            if result.is_null() {
                "not run".into()
            } else {
                format!(
                    "exit {}{}, {count}",
                    result["exitCode"],
                    if result["timedOut"] == true {
                        ", timed out"
                    } else {
                        ""
                    }
                )
            }
        )
    };
    let mut lines = vec![format!(
        "Opened by an AI Company OS agent run ({run}). **Unverified until a person reviews it.**"
    )];
    let c = &input["continuation"];
    if c.is_object() {
        lines.push(String::new());
        lines.push(format!("Replaces #{}: continues its reviewed head `{}` with the requested rework. #{} and its review stay as they are.",c["number"],c["headSha"].as_str().unwrap_or_default(),c["number"]))
    }
    lines.push(String::new());
    lines.push(format!("Task: {task}"));
    let paths = files
        .iter()
        .filter(|f| !f["content"].is_null())
        .map(|f| format!("`{}`", f["path"].as_str().unwrap()))
        .collect::<Vec<_>>()
        .join(", ");
    if !paths.is_empty() || deleted.is_empty() {
        lines.push(format!(
            "Files changed: {}",
            if paths.is_empty() { "none" } else { &paths }
        ))
    }
    if !deleted.is_empty() {
        lines.push(format!(
            "Files deleted: {}",
            deleted
                .iter()
                .map(|d| format!(
                    "`{}` (was `{}`)",
                    d["path"].as_str().unwrap(),
                    d["sha256"].as_str().unwrap()
                ))
                .collect::<Vec<_>>()
                .join(", ")
        ))
    }
    lines.push(format!("Sandbox tests before publishing: `{command}` (test profile version {}): {description}; log digest `{}`.",input["testProfile"]["version"],aicos_workspace::revision(log.as_bytes())));
    if !passed {
        lines.push(String::new());
        lines.push(match outcome{"all_skipped"=>"Kept as a draft: no test passed outright. Every test was skipped, marked TODO or an expected failure, so nothing verified the change.","unreadable_report"=>"Kept as a draft: the runner's summary was missing, cut off or did not add up, so the result is unknown. The full log is stored with the run.",_=>"Kept as a draft until the tests pass."}.into())
    }
    let mut body = json!({"title":title,"body":lines.join("\n")});
    if !passed {
        body["draft"] = true.into()
    }
    (
        format!(
            "{}\n\nAI Company OS run {run}",
            task.chars().take(60).collect::<String>()
        ),
        body,
    )
}
pub async fn run(
    e: &Executor,
    repo: Repository<'_>,
    dir: &Path,
    input: &Value,
    cancel: &CancellationToken,
) -> Result<Value, JobError> {
    let base = input["baseSha"].as_str().unwrap();
    let paths = input["paths"].as_array().unwrap();
    let profile = &input["testProfile"];
    let mut net = false;
    let mut deleted = Vec::new();
    let mut changes = Vec::new();
    let files;
    let working;
    let temp;
    if let Some(recorded) = input["files"].as_array() {
        files = recorded.clone();
        if files.len() != paths.len()
            || files.iter().zip(paths).any(|(f, p)| &f["path"] != p)
            || files
                .iter()
                .map(|f| f["path"].as_str())
                .collect::<HashSet<_>>()
                .len()
                != files.len()
        {
            return Err(JobError::invalid(
                "invalid pool job input: files: do not match paths",
            ));
        }
        std::fs::create_dir_all(&e.workspace_root)?;
        temp = tempfile::Builder::new()
            .prefix("verify-")
            .tempdir_in(&e.workspace_root)?;
        working = temp.path().join("source");
        let bytes = match state::cached(dir, base, None) {
            Some(b) => b,
            None => repo.archive(base).await?,
        };
        state::extract(&bytes, &working, Some(cancel))?;
        for f in &files {
            let p = f["path"].as_str().unwrap();
            let prior = fs::revision(&working, p, true)?;
            if f["content"].is_null() {
                if prior.is_none() {
                    continue;
                }
                deleted.push(json!({"path":p,"sha256":prior}));
            }
            if prior != state::digest(&f["content"]) {
                net = true
            }
            fs::apply(&working, p, &f["content"])?;
            changes.push(f.clone());
        }
        for f in &files {
            let p = f["path"].as_str().unwrap();
            if f["content"].is_null() {
                if fs::path(&working, p, false)?.is_file() {
                    return Err(JobError::new(
                        "RepositoryNotReady",
                        "the verification copy still holds a deleted file",
                    ));
                }
            } else if fs::revision(&working, p, false)? != state::digest(&f["content"]) {
                return Err(JobError::new(
                    "RepositoryNotReady",
                    "the verification copy does not hold the recorded content",
                ));
            }
        }
    } else {
        if !dir.is_dir() {
            return Ok(json!({"status":"lost"}));
        }
        working = dir.to_owned();
        files = paths
            .iter()
            .map(|p| {
                let p = p.as_str().unwrap();
                Ok(json!({"path":p,"content":String::from_utf8_lossy(&fs::read(dir,p)?)}))
            })
            .collect::<Result<Vec<_>, JobError>>()?;
        changes = files.clone();
        net = true;
    }
    let digests = files
        .iter()
        .map(|f| (f["path"].as_str().unwrap(), state::digest(&f["content"])))
        .collect::<Vec<_>>();
    let revision = aicos_workspace::tree_revision(
        base,
        digests.iter().map(|(p, d)| (*p, d.as_deref())).collect(),
    );
    if input["requireChange"] == true && !net {
        return Ok(json!({"status":"unchanged","revision":revision}));
    }
    let runner = profile["runner"].as_str().unwrap();
    let result = if e.runners.iter().any(|n| n == runner) {
        sandbox(&working, profile, cancel, &e.retired()).await?
    } else {
        Value::Null
    };
    if cancel.is_cancelled() {
        return Err(JobError::new("PoolJobFailed", "the lease ended"));
    }
    use aicos_sandbox::report::{Output, Runner, classify};
    let report = serde_json::to_value(classify(
        if runner == "node_test" {
            Runner::Node
        } else {
            Runner::Python
        },
        (!result.is_null()).then(|| Output {
            stdout: result["stdout"].as_str().unwrap_or_default(),
            stderr: result["stderr"].as_str().unwrap_or_default(),
            success: result["exitCode"] == 0,
            timed_out: result["timedOut"] == true,
        }),
    ))
    .unwrap();
    let passed = report["outcome"] == "passed";
    let mut out = json!({"sandbox":result,"testRunner":runner,"revision":revision});
    if files.iter().any(|f| f["content"].is_null()) {
        out["deleted"] = json!(deleted)
    }
    if input["repair"] == true
        && report["outcome"] == "failed"
        && report["tests"].as_u64().unwrap_or(0) > 0
        && report["failed"].as_u64().unwrap_or(0) > 0
    {
        out["status"] = "repair".into();
        return Ok(out);
    }
    if input["onlyIfGreen"] == true && !passed {
        out["status"] = "withheld".into();
        return Ok(out);
    }
    let (commit, mut body) = message(input, &files, &deleted, &report, &result);
    if repo.token.len() >= 4 {
        body["body"] = body["body"]
            .as_str()
            .unwrap()
            .replace(&repo.token, "[REDACTED]")
            .into();
    }
    let res = publication::verified(
        &repo,
        base,
        input["branch"].as_str().unwrap(),
        input["defaultBranch"].as_str().unwrap(),
        &changes,
        &commit,
        body,
    )
    .await?;
    if res["status"] == "published" {
        out["draft"] = (!passed).into()
    }
    out.as_object_mut()
        .unwrap()
        .extend(res.as_object().unwrap().clone());
    Ok(out)
}
