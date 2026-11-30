//! Actions beside a failed delivery attempt, pinned to the observed task version and files.
use super::*;
fn test_sentence(t: &Value) -> String {
    if t.is_null() {
        return "No test result was recorded.".into();
    }
    let what = if t["source"] == "pre_publish" {
        "final test before publishing"
    } else {
        "last test"
    };
    let how = match t["outcome"].as_str() {
        None => "gave no result".into(),
        Some("no_tests") => "ran no tests".into(),
        Some("all_skipped") => "skipped every test".into(),
        Some("unreadable_report") => "left an unreadable report".into(),
        Some("missing_dependencies") => "could not run (dependencies missing)".into(),
        Some("timed_out") => "timed out".into(),
        Some("unsupported_runner") => "could not run (runner not available)".into(),
        Some(s) => s.replace('_', " "),
    };
    let exit = t["exitCode"]
        .as_i64()
        .map(|n| format!(" (exit {n})"))
        .unwrap_or_default();
    let later = if t["afterLastWrite"] == true {
        ""
    } else {
        ", before later changes"
    };
    format!("Its {what} {how}{exit}{later}.")
}
fn file_facts(source: &Value) -> String {
    if source.is_null() {
        return String::new();
    }
    let withheld = if source["withheld"] == true {
        "Its publication was withheld, so nothing reached the repository. "
    } else {
        ""
    };
    let files = if source["pin"].is_null() {
        format!(
            "Its files cannot be continued from: {}",
            source["refusal"]["message"]
                .as_str()
                .unwrap_or("they are not usable.")
        )
    } else {
        let n = source["files"].as_u64().unwrap_or(0);
        let d = source["deletions"].as_u64().unwrap_or(0);
        let deleted = if d > 0 {
            format!(" ({d} deleted)")
        } else {
            String::new()
        };
        format!(
            "Its {n} {}{deleted} are recorded intact and a new run can continue from them.",
            if n == 1 { "file" } else { "files" }
        )
    };
    format!("{withheld}{} {files}", test_sentence(&source["lastTest"]))
}
pub(super) fn action(
    role: &str,
    task: &Value,
    run: &Value,
    auth: &Value,
    waits: &Value,
    source: &Value,
) -> (Value, String, Value) {
    let id = s(task, "id");
    let title = s(task, "title");
    let state = s(task, "state");
    let startable = matches!(state, "failed" | "ready");
    let pin = &source["pin"];
    let base = |kind: &str, permitted: bool| json!({"taskId":id,"taskTitle":title,"taskState":state,"taskVersion":task["version"],"failedRunId":run["id"],"waitsFor":waits,"authorization":auth,"continueFrom":source,"kind":kind,"permitted":permitted});
    let mut target = subject("task", id);
    let facts = file_facts(source);
    let join = |xs: &[&str]| {
        xs.iter()
            .copied()
            .filter(|x| !x.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
    };
    let employee = s(auth, "agentName");
    let version = &auth["taskVersion"];
    if startable && !waits.is_null() {
        let waited = s(waits, "title");
        let open = || {
            remedy::action(
                role,
                "prepare_task",
                &format!("Open \"{waited}\", which it waits for"),
                subject("task", s(waits, "taskId")),
            )
        };
        if auth.is_null() {
            return (
                Value::Null,
                join(&[
                    &format!(
                        "It waits for \"{waited}\", so it cannot run again until that is accepted."
                    ),
                    &facts,
                ]),
                open(),
            );
        }
        let current = auth["current"] == true;
        let (note, action) = if current {
            let starts = &auth["startsFrom"];
            let terms = if starts.is_null() {
                "starts a clean run".into()
            } else if starts["runId"] == run["id"] {
                "continues from this attempt’s files".into()
            } else {
                format!(
                    "continues from the files of run {}",
                    s(starts, "runId").chars().take(8).collect::<String>()
                )
            };
            let date = s(auth, "expiresAt").get(..10).unwrap_or("");
            (
                format!(
                    "{employee}'s start is authorized and waits for \"{waited}\". When that is accepted, the authorization moves \"{title}\" to Ready and starts the run itself; you do not need to move it. The authorization expires {date} and {terms}."
                ),
                open(),
            )
        } else {
            (
                format!(
                    "{employee}'s start was authorized for version {version} of the task, which has changed since (now {}), so it will not start when \"{waited}\" is accepted. Authorize the start again on the task.",
                    task["version"]
                ),
                remedy::action(role, "prepare_task", "Authorize the start again", target),
            )
        };
        return (
            base("await_authorization", false),
            join(&[&note, &facts]),
            action,
        );
    }
    if !startable {
        return (
            Value::Null,
            String::new(),
            remedy::action(role, "prepare_task", "Open the task", target),
        );
    }
    if !pin.is_null() || state == "ready" {
        target["agentId"] = run["agentId"].clone();
        if !task["repo"].is_null() {
            target["repositoryId"] = task["repo"].clone();
        }
        if !pin.is_null() {
            target["startFrom"] = pin.clone();
        }
    }
    if state == "failed" {
        let changes = if auth.is_null() {
            String::new()
        } else {
            format!(
                "Moving it to Ready changes the task, so the start authorized for {employee} at version {version} will not run; start the run from its preview instead."
            )
        };
        let label = if pin.is_null() {
            "Move task to Ready"
        } else {
            "Continue from this attempt"
        };
        (
            base("move_to_ready", aicos_authz::can(role, "task.review")),
            join(&[&facts, &changes]),
            remedy::action(role, "retry_task", label, target),
        )
    } else {
        let (label, notes) = if pin.is_null() {
            (
                "Open the run preview",
                "It is back in Ready; a new run can start from its preview.",
            )
        } else {
            (
                "Continue from this attempt",
                "It is back in Ready; the run preview opens on this attempt’s files and you confirm the start there.",
            )
        };
        (
            base("start_run", aicos_authz::can(role, "run.start")),
            join(&[&facts, notes]),
            remedy::action(role, "start_run", label, target),
        )
    }
}
