use super::JobError;
use serde_json::{Value, json};
use std::sync::LazyLock;

static INPUT: LazyLock<jsonschema::Validator> = LazyLock::new(|| {
    jsonschema::options()
        .should_validate_formats(true)
        .build(
            &serde_json::from_str(include_str!("../contracts/private-job.schema.json"))
                .expect("pool input contract"),
        )
        .expect("valid pool input schema")
});
pub fn check(kind: &str, input: &Value) -> Result<(), JobError> {
    let job = json!({"kind":kind,"input":input});
    if !INPUT.is_valid(&job) {
        return Err(JobError::invalid("invalid pool job input"));
    }
    // JSON Schema represents the structural types; preserve the relative-path refinement
    // before resolving any repository credentials or acting on a provider.
    let valid_path = |p: &Value| {
        p.as_str().is_some_and(|p| {
            p.encode_utf16().count() <= 300
                && !p.starts_with('/')
                && !p.contains('\0')
                && !p.split('/').any(|s| s == "..")
        })
    };
    if input["paths"]
        .as_array()
        .is_some_and(|paths| paths.iter().any(|p| !valid_path(p)))
        || [
            "/writes",
            "/files",
            "/recovery/writes",
            "/recovery/files",
            "/recovery/manifest/history",
            "/recovery/manifest/files",
        ]
        .into_iter()
        .filter_map(|p| input.pointer(p).and_then(Value::as_array))
        .flatten()
        .any(|row| !valid_path(&row["path"]))
    {
        return Err(JobError::invalid(
            "invalid pool job input: paths must be relative paths inside the workspace",
        ));
    }
    if let Some(recovery) = input.get("recovery") {
        let files = recovery.get("files").is_some();
        let writes = recovery.get("writes").is_some();
        if files != recovery.get("manifest").is_some() || files == writes {
            return Err(JobError::invalid(
                "invalid pool job input: either writes, or files with their manifest",
            ));
        }
    }
    if let Some(messages) = input["messages"].as_array() {
        for call in messages
            .iter()
            .filter_map(|m| m["toolCalls"].as_array())
            .flatten()
        {
            fn bounded(value: &Value, depth: usize) -> bool {
                match value {
                    Value::Object(m) => depth < 8 && m.values().all(|v| bounded(v, depth + 1)),
                    Value::Array(a) => depth < 8 && a.iter().all(|v| bounded(v, depth + 1)),
                    _ => true,
                }
            }
            if !bounded(&call["arguments"], 0) || call["arguments"].to_string().len() > 65536 {
                return Err(JobError::invalid(
                    "invalid pool job input: tool arguments exceed the bound",
                ));
            }
        }
    }
    Ok(())
}
