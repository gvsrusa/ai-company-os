use super::rejected;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::LazyLock};
use temporalio_common::error::ApplicationFailure;
use temporalio_sdk::activities::ActivityError;

static RELEASES: LazyLock<HashMap<String, String>> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../packages/domain/src/pool-feature-releases.json"
    ))
    .expect("valid pool feature release manifest")
});

pub(super) fn supports(version: &str, feature: &str) -> Option<bool> {
    static PATTERN: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"^aicos-private-worker/(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$").unwrap()
    });
    let c = PATTERN.captures(version)?;
    let v = [
        c[1].parse::<u32>().ok()?,
        c[2].parse::<u32>().ok()?,
        c[3].parse::<u32>().ok()?,
    ];
    let minimum = RELEASES
        .get(feature)?
        .split('.')
        .filter_map(|v| v.parse::<u32>().ok())
        .collect::<Vec<_>>();
    match v.as_slice().cmp(&minimum) {
        std::cmp::Ordering::Greater => Some(true),
        std::cmp::Ordering::Less => Some(false),
        std::cmp::Ordering::Equal if c.get(4).is_none() => Some(true),
        _ => None,
    }
}
fn text(name: &str) -> Option<&'static str> {
    Some(match name {
        "output_allowance" => "cannot enforce the run's output allowance",
        "workspace_state" => "cannot verify its working copy against the run's records",
        "publish_files" => "cannot publish from a clean copy of the recorded changes",
        "workspace_recovery" => {
            "cannot rebuild a lost working copy and run the operation in the same job"
        }
        "read_window" => "cannot read one bounded page of a file",
        "plan_call" => "cannot make a tool-free planning call",
        "workspace_edit" => "cannot make a targeted text replacement in a file",
        "read_revision" => "cannot give a file's revision with a bounded page",
        "workspace_search" => "cannot search the working copy for a literal",
        "workspace_children" => "cannot list a directory's immediate entries",
        "write_precondition" => "cannot check a whole-file write against the file's revision",
        "compact_recovery" => {
            "cannot rebuild a lost working copy from the latest content of each file"
        }
        "workspace_delete" => "cannot delete a file or carry a recorded deletion",
        "publish_only_if_green" => "cannot withhold a publication whose final tests did not pass",
        "require_change" => "cannot refuse to publish files that change nothing in the repository",
        _ => return None,
    })
}
fn operation(name: &str) -> &'static str {
    match name {
        "model_step" => "model step",
        "prepare_workspace" => "workspace preparation",
        "workspace_list" => "workspace listing",
        "workspace_read" => "workspace read",
        "workspace_write" => "workspace write",
        "workspace_edit" => "workspace edit",
        "workspace_search" => "workspace search",
        "workspace_children" => "directory entries listing",
        "workspace_delete" => "file deletion",
        "workspace_tool" => "workspace operation",
        "run_tests" => "test run",
        "publish" => "publication",
        "baseline_tests" => "baseline test check",
        "plan_step" => "planning call",
        _ => "workspace operation",
    }
}

pub(super) fn release(needs: &[&str]) -> String {
    let version = needs
        .iter()
        .filter_map(|name| RELEASES.get(*name))
        .filter_map(|s| {
            let mut v = s.split('.').filter_map(|n| n.parse::<u32>().ok());
            Some([v.next()?, v.next()?, v.next()?])
        })
        .chain([[0, 4, 0]])
        .max()
        .unwrap();
    format!(
        "aicos-private-worker/{}.{}.{}",
        version[0], version[1], version[2]
    )
}
pub(super) fn pickup(job: &Value, seconds: u64) -> ActivityError {
    let Some(version) = job["passed_over_version"]
        .as_str()
        .filter(|s| !s.is_empty())
    else {
        return rejected(
            "PoolOffline",
            format!(
                "pool_offline: no private worker of the pool leased the work within {seconds} seconds"
            ),
        );
    };
    let op = job["operation"].as_str().unwrap_or("model_step");
    let needs = job["needs"]
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>())
        .unwrap_or_else(|| {
            if op == "model_step" {
                vec!["output_allowance"]
            } else {
                vec![]
            }
        });
    let why = needs
        .iter()
        .filter_map(|n| text(n))
        .collect::<Vec<_>>()
        .join(" and ");
    let why = if why.is_empty() {
        "cannot take it"
    } else {
        &why
    };
    let effect = match op {
        "model_step" => "no model call was made",
        "publish" => "nothing was tested or published",
        "run_tests" => "no test ran",
        _ => "nothing ran",
    };
    let rel = release(&needs);
    rejected(
        "PoolWorkerOutdated",
        format!(
            "pool_worker_outdated: no private worker of the pool at {rel} or later took the {} within {seconds} seconds; a worker on {version} passed it over because it {why}, so {effect}. Upgrade every worker of the pool to {rel} or later",
            operation(op)
        ),
    )
}

fn outdated(msg: &str, features: &[&str]) -> ActivityError {
    rejected(
        "PoolWorkerOutdated",
        format!(
            "pool_worker_outdated: the private worker is older than this platform and cannot {msg}; upgrade the private worker ({} or later)",
            release(features)
        ),
    )
}

pub(super) fn failed(job: &Value, kind: &str, input: &Value) -> Result<Value, ActivityError> {
    let expired = job["status"] == "expired";
    let code = job["error_type"].as_str().unwrap_or("");
    let message = job["error_message"].as_str().unwrap_or("failed");
    if expired && code == "RunDeadlinePassed" {
        return Err(rejected(
            "RunDeadlinePassed",
            format!(
                "run_deadline_passed: {}",
                job["error_message"]
                    .as_str()
                    .unwrap_or("the run's time limit ended")
            ),
        ));
    }
    if !expired && code == "PoolInputInvalid" {
        if kind == "model_step" && message.contains("maxOutputTokens") {
            return Err(outdated(
                "enforce the run's output allowance, so it made no model call",
                &[],
            ));
        }
        if kind == "workspace_tool" {
            if !message.contains("\"workspaceState\"") && !message.contains("\"recovery\"") {
                let name = input["name"].as_str().unwrap_or("");
                let detail = match name {
                    "workspace_edit" => Some((
                        "workspace_edit",
                        "make a targeted edit; nothing was changed. Write the whole file with workspace_write, or ask the company to upgrade the private worker",
                    )),
                    "workspace_delete" => Some((
                        "workspace_delete",
                        "delete a file; nothing was deleted. Ask the company to upgrade the private worker",
                    )),
                    _ if input.get("writeGuard").is_some()
                        && message.contains("\"writeGuard\"") =>
                    {
                        Some((
                            "write_precondition",
                            "check a whole-file write against the file's revision; nothing was written. Change the file with workspace_edit, or ask the company to upgrade the private worker",
                        ))
                    }
                    "workspace_children" => Some((
                        "workspace_children",
                        "list a directory's immediate entries; nothing was read. Use workspace_list on a subdirectory, or ask the company to upgrade the private worker",
                    )),
                    "workspace_search" => Some((
                        "workspace_search",
                        "search the working copy; nothing was read. Use workspace_list and workspace_read, or ask the company to upgrade the private worker",
                    )),
                    _ if input["readRevision"] == true && message.contains("\"readRevision\"") => {
                        Some((
                            "read_revision",
                            "give a file's revision with a page; read the whole file (at most 200000 bytes) without maxBytes and cursor for its revision, or ask the company to upgrade the private worker",
                        ))
                    }
                    _ => None,
                };
                if let Some((feature, detail)) = detail {
                    return Ok(
                        json!({"status":"error","message":format!("the private worker is older than {} and cannot {detail}",release(&[feature]))}),
                    );
                }
            }
            if message.contains("\"readWindow\"") && !message.contains("\"workspaceState\"") {
                return Ok(
                    json!({"status":"error","message":"the private worker is older than aicos-private-worker/0.5.0 and cannot read part of a file; read the whole file (at most 200000 bytes) without maxBytes and cursor, or ask the company to upgrade the private worker"}),
                );
            }
        }
        if matches!(kind, "workspace_tool" | "run_tests") {
            if input["recovery"].get("manifest").is_some()
                && ["\"manifest\"", "\"files\"", "recovery.writes"]
                    .iter()
                    .any(|m| message.contains(m))
            {
                return Err(outdated(
                    "rebuild a lost working copy from the latest content of each file, so it did nothing",
                    &["compact_recovery"],
                ));
            }
            if message.contains("\"recovery\"") {
                return Err(outdated(
                    "rebuild a lost working copy and run the operation in the same job, so it did nothing",
                    &["workspace_recovery"],
                ));
            }
        }
        if matches!(kind, "workspace_tool" | "run_tests" | "publish")
            && message.contains(if kind == "publish" {
                "\"files\""
            } else {
                "\"workspaceState\""
            })
        {
            let action = if kind == "publish" {
                "publish from a clean copy of the recorded changes"
            } else {
                "verify its working copy against the run's records or list a large repository completely"
            };
            return Err(outdated(&format!("{action}, so it did nothing"), &[]));
        }
    }
    let retry = job["retryable"] == true && !expired;
    let kind = if expired {
        "PoolJobExpired"
    } else {
        match code {
            "ProviderError" if retry => "ProviderUnavailable",
            "PoolInputInvalid" | "PoolTenantMismatch" | "SecretUnavailable" | "ProviderError"
            | "RepositoryNotReady" => code,
            _ => "PoolJobFailed",
        }
    };
    let message = if expired {
        message.to_owned()
    } else {
        format!("the private worker reported: {message}")
    };
    Err(ActivityError::application(
        ApplicationFailure::builder(message)
            .type_name(kind.into())
            .non_retryable(!retry)
            .build(),
    ))
}
