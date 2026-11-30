use serde_json::Value;

// Existing targets predate some action schemas. Match JS interpolation for JSON values and
// use the historical title when a method required by the title cannot run on its stored field.
fn text(value: &Value) -> String {
    match value {
        Value::Object(_) => "[object Object]".into(),
        Value::Array(a) => a
            .iter()
            .map(|v| if v.is_null() { String::new() } else { text(v) })
            .collect::<Vec<_>>()
            .join(","),
        Value::String(s) => s.clone(),
        _ => aicos_js_json::stringify::ordinary(value),
    }
}
fn slice(value: &Value, start: usize, end: usize) -> Option<String> {
    match value {
        Value::String(s) => Some(String::from_utf16_lossy(
            &s.encode_utf16()
                .skip(start)
                .take(end - start)
                .collect::<Vec<_>>(),
        )),
        Value::Array(a) => Some(text(&Value::Array(
            a.iter().skip(start).take(end - start).cloned().collect(),
        ))),
        _ => None,
    }
}
fn length(v: &Value) -> Option<String> {
    match v {
        Value::Array(a) => Some(a.len().to_string()),
        Value::String(s) => Some(s.encode_utf16().count().to_string()),
        Value::Object(o) => o.get("length").map(text),
        _ => None,
    }
}
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
pub(in crate::resources) fn title(action: &str, t: &Value) -> String {
    let field = |k: &str| t.get(k).map(text);
    let fallback = match action {
        "pull_request.merge" => "Merge a pull request",
        "http.write" => "Write to an HTTP integration",
        "mcp.call" => "Call an MCP tool",
        "data.export" => "Export data",
        "deployment.promote" => "Promote a deployment",
        "architecture.reuse" => "Reuse an architecture decision",
        "contract.retire_exception" => "Retire a contract version by exception",
        "change.implement" => "Implement a change",
        _ => return action.to_owned(),
    };
    let rendered = (|| {
        Some(match action {
            "pull_request.merge" => format!(
                "Merge {}/{}#{} at {} into {}",
                field("owner")?,
                field("repo")?,
                field("number")?,
                slice(&t["headSha"], 0, 12)?,
                field("baseBranch")?
            ),
            "http.write" => format!(
                "{} {} on {}",
                field("method")?,
                field("path")?,
                field("alias")?
            ),
            "mcp.call" => format!("Call {} on {}", field("tool")?, field("alias")?),
            "data.export" => format!(
                "Export query {} from {} as CSV",
                slice(&t["queryDigest"], 7, 19)?,
                field("alias")?
            ),
            "deployment.promote" => {
                let from = match t.get("replaces") {
                    None => String::new(),
                    Some(v) if !truthy(v) => ", first launch".into(),
                    Some(v) => {
                        let mut from = format!(", replacing {}", slice(&v["revision"], 0, 12)?);
                        if v["revision"] == t["revision"] && truthy(&v["artifactDigest"]) {
                            from.push_str(&format!(" ({})", slice(&v["artifactDigest"], 7, 19)?));
                        }
                        from
                    }
                };
                format!(
                    "Promote {} ({}) to {}{}",
                    slice(&t["revision"], 0, 12)?,
                    slice(&t["artifactDigest"], 7, 19)?,
                    field("environment")?,
                    from
                )
            }
            "architecture.reuse" => format!(
                "Consolidate {} capability requests into one shared capability",
                length(&t["requestIds"])?
            ),
            "contract.retire_exception" => format!(
                "Retire interface version {} with {} consumer(s) not migrated",
                slice(&t["interfaceVersionId"], 0, 8)?,
                length(&t["unmigratedConsumerApplicationIds"])?
            ),
            _ => format!(
                "Implement high-risk change {}",
                slice(&t["changeRecordId"], 0, 8)?
            ),
        })
    })();
    rendered
        .filter(|s| !s.contains("undefined"))
        .unwrap_or_else(|| format!("{fallback} (earlier request format)"))
}
