use super::*;
use crate::tenants::{issue, type_name};
use std::{path::PathBuf, process::Stdio, sync::LazyLock, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command, sync::Semaphore};

const PATTERN: &str = r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$";
pub(super) static VERSION: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::RegexBuilder::new(PATTERN)
        .unicode(false)
        .build()
        .unwrap()
});
pub(super) fn candidate_fields(req: &Request, require_version: bool) -> Result<Value, Problem> {
    let fields = input::object(req)?;
    let mut errors = vec![];
    let order = if require_version {
        ["semanticVersion", "contract"]
    } else {
        ["contract", "semanticVersion"]
    };
    for field in order {
        let value = fields.get(field);
        if field == "contract" {
            if !value.is_some_and(Value::is_object) {
                errors.push(issue(
                    field,
                    &format!(
                        "Invalid input: expected record, received {}",
                        type_name(value)
                    ),
                ));
            }
        } else if require_version || value.is_some() {
            match value.and_then(Value::as_str) {
                None => errors.push(issue(
                    field,
                    &format!(
                        "Invalid input: expected string, received {}",
                        type_name(value)
                    ),
                )),
                Some(v) if !VERSION.is_match(v) => errors.push(issue(
                    field,
                    &format!("Invalid string: must match pattern /{PATTERN}/"),
                )),
                _ => {}
            }
        }
    }
    input::check_keys(fields, &order, &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Value::Object(fields.clone()))
}

pub(super) fn require_valid(
    protocol: &str,
    checked: &Value,
    candidate: bool,
) -> Result<(), Problem> {
    if checked["ok"] == true {
        return Ok(());
    }
    let label = match protocol {
        "openapi" => "OpenAPI document",
        "asyncapi" => "AsyncAPI document",
        "json_schema_event" => "JSON Schema (Draft 2020-12) event schema",
        _ => return Err(Problem::Internal),
    };
    let which = if candidate { "candidate" } else { "contract" };
    let errors = checked["errors"]
        .as_array()
        .ok_or(Problem::Internal)?
        .iter()
        .map(|v| {
            v.as_str()
                .map(|s| issue("contract", s))
                .ok_or(Problem::Internal)
        })
        .collect::<Result<Vec<_>, _>>()?;
    Err(Problem::ValidationDetail(
        format!("The {which} is not a valid, self-contained {label}."),
        json!(errors),
    ))
}

/// The pinned parser handles documents requiring full reference resolution and schema diagnostics.
async fn parser_check(doc: &Value) -> Result<Value, Problem> {
    static SLOTS: Semaphore = Semaphore::const_new(4);
    let _permit = SLOTS.acquire().await.map_err(|_| Problem::Internal)?;
    let root = std::env::current_dir().map_err(|_| Problem::Internal)?;
    let script = root
        .ancestors()
        .map(|d| d.join("packages/application-catalog/openapi-parser.mjs"))
        .find(|p| p.is_file())
        .or_else(|| std::env::var_os("AICOS_OPENAPI_PARSER").map(PathBuf::from))
        .ok_or(Problem::Internal)?;
    let mut command = Command::new("node");
    command.env_clear();
    if let Some(path) = std::env::var_os("PATH") {
        command.env("PATH", path);
    }
    let mut child = command
        .arg(script)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| Problem::Internal)?;
    let mut input = child.stdin.take().ok_or(Problem::Internal)?;
    let encoded = serde_json::to_vec(doc).map_err(|_| Problem::Internal)?;
    let output = tokio::time::timeout(Duration::from_secs(30), async move {
        input.write_all(&encoded).await?;
        drop(input);
        child.wait_with_output().await
    })
    .await
    .map_err(|_| Problem::Internal)?
    .map_err(|_| Problem::Internal)?;
    if !output.status.success() {
        return Err(Problem::Internal);
    }
    let check: Value = serde_json::from_slice(&output.stdout).map_err(|_| Problem::Internal)?;
    if check["ok"] != true {
        return Ok(check);
    }
    let operations = aicos_catalog::openapi::operations(doc);
    if operations.as_array().is_some_and(|v| v.len() > 2000) {
        return Ok(json!({"ok":false,"errors":["too many operations (max 2000)"]}));
    }
    Ok(
        json!({"ok":true,"openapi":doc["openapi"],"title":doc["info"]["title"].as_str().unwrap_or_default(),"operations":operations}),
    )
}

pub(super) async fn validate_contract(protocol: &str, doc: &Value) -> Result<Value, Problem> {
    match protocol {
        "asyncapi" => Ok(aicos_catalog::asyncapi::validate(doc)),
        "json_schema_event" => serde_json::from_str(&aicos_catalog::event_schema::validate(doc))
            .map_err(|_| Problem::Internal),
        "openapi" => {
            if !doc.is_object() {
                return Ok(json!({"ok":false,"errors":["contract must be a JSON object"]}));
            }
            let valid = doc["openapi"]
                .as_str()
                .and_then(|s| s.rsplit_once('.'))
                .is_some_and(|(prefix, patch)| {
                    matches!(prefix, "3.0" | "3.1")
                        && !patch.is_empty()
                        && patch.bytes().all(|b| b.is_ascii_digit())
                });
            if !valid {
                return Ok(
                    json!({"ok":false,"errors":["only OpenAPI 3.0.x and 3.1.x documents are supported"]}),
                );
            }
            let checked = match aicos_catalog::openapi::check(doc) {
                Some(result) => result,
                None => parser_check(doc).await?,
            };
            if checked["ok"] != true {
                return Ok(checked);
            }
            Ok(
                json!({"ok":true,"protocol":protocol,"specVersion":checked["openapi"],"title":checked["title"],"operations":checked["operations"]}),
            )
        }
        _ => Err(Problem::Internal),
    }
}
