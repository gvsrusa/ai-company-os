//! Pool model output crosses the private-worker boundary, so verify the full result shape.
use serde_json::Value;

fn kind(v: Option<&Value>) -> &'static str {
    match v {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::String(_)) => "string",
        Some(Value::Number(_)) => "number",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}
fn missing(path: &str, expected: &str, v: Option<&Value>) -> String {
    format!(
        "{path}: Invalid input: expected {expected}, received {}",
        kind(v)
    )
}
fn string<'a>(
    v: &'a Value,
    k: &str,
    path: &str,
    min: usize,
    max: usize,
) -> Result<&'a str, String> {
    let path = format!("{path}{k}");
    let s = v[k]
        .as_str()
        .ok_or_else(|| missing(&path, "string", v.get(k)))?;
    let len = s.encode_utf16().count();
    if len < min {
        return Err(format!(
            "{path}: Too small: expected string to have >={min} characters"
        ));
    }
    if len > max {
        return Err(format!(
            "{path}: Too big: expected string to have <={max} characters"
        ));
    }
    Ok(s)
}
fn count(v: &Value, k: &str, path: &str) -> Result<(), String> {
    let val = v.get(k);
    let path = format!("{path}{k}");
    let n = val
        .and_then(Value::as_f64)
        .ok_or_else(|| missing(&path, "number", val))?;
    let detail = if n.fract() != 0.0 {
        Some("Invalid input: expected int, received number")
    } else if n < -9_007_199_254_740_991.0 {
        Some("Too small: expected int to be >=-9007199254740991")
    } else if n > 9_007_199_254_740_991.0 {
        Some("Too big: expected int to be <=9007199254740991")
    } else if n < 0. {
        Some("Too small: expected number to be >=0")
    } else if n > 100_000_000. {
        Some("Too big: expected number to be <=100000000")
    } else {
        None
    };
    if let Some(detail) = detail {
        return Err(format!("{path}: {detail}"));
    }
    Ok(())
}
fn keys(v: &Value, allowed: &[&str], path: &str) -> Result<(), String> {
    let m = v
        .as_object()
        .ok_or_else(|| missing(path, "object", Some(v)))?;
    let extra = m
        .keys()
        .filter(|k| !allowed.contains(&k.as_str()))
        .map(|k| format!("\"{k}\""))
        .collect::<Vec<_>>();
    if !extra.is_empty() {
        return Err(format!(
            "{path}: Unrecognized key{}: {}",
            if extra.len() == 1 { "" } else { "s" },
            extra.join(", ")
        ));
    }
    Ok(())
}
fn depth(v: &Value, d: usize) -> bool {
    if !v.is_object() && !v.is_array() {
        return true;
    }
    d < 8
        && v.as_object()
            .into_iter()
            .flat_map(|m| m.values())
            .chain(v.as_array().into_iter().flatten())
            .all(|v| depth(v, d + 1))
}
pub(crate) fn validate(v: &Value) -> Result<(), String> {
    if !v.is_object() {
        return Err(missing("(root)", "object", Some(v)));
    }
    match v["ok"].as_bool() {
        None => return Err("ok: Invalid discriminator value. Expected 'true' | 'false'".into()),
        Some(false) => {
            if !v["transient"].is_boolean() {
                return Err(missing("transient", "boolean", v.get("transient")));
            }
            string(v, "error", "", 0, 1000)?;
            count(v, "latencyMs", "")?;
            return keys(v, &["ok", "transient", "error", "latencyMs"], "(root)");
        }
        _ => (),
    }
    let adapter = &v["adapter"];
    if !adapter.is_object() {
        return Err(missing("adapter", "object", v.get("adapter")));
    }
    for (k, max) in [("id", 100), ("provider", 100), ("model", 200)] {
        string(adapter, k, "adapter.", 1, max)?;
    }
    keys(adapter, &["id", "provider", "model"], "adapter")?;
    let r = &v["response"];
    if !r.is_object() {
        return Err(missing("response", "object", v.get("response")));
    }
    string(r, "content", "response.", 0, 200_000)?;
    let tools = r["toolCalls"]
        .as_array()
        .ok_or_else(|| missing("response.toolCalls", "array", r.get("toolCalls")))?;
    for (i, t) in tools.iter().enumerate() {
        let path = format!("response.toolCalls.{i}");
        if !t.is_object() {
            return Err(missing(&path, "object", Some(t)));
        }
        let prefix = format!("{path}.");
        string(t, "id", &prefix, 1, 200)?;
        string(t, "name", &prefix, 1, 64)?;
        if !t["arguments"].is_object() {
            return Err(missing(
                &format!("{prefix}arguments"),
                "record",
                t.get("arguments"),
            ));
        }
        if !depth(&t["arguments"], 0) {
            return Err(format!(
                "{prefix}arguments: arguments nest deeper than 8 levels"
            ));
        }
        if aicos_js_json::stringify::ordinary(&t["arguments"]).len() > 65_536 {
            return Err(format!("{prefix}arguments: arguments exceed 65536 bytes"));
        }
        if t.get("invalid").is_some() {
            string(t, "invalid", &prefix, 0, 500)?;
        }
        keys(t, &["id", "name", "arguments", "invalid"], &path)?;
    }
    if tools.len() > 32 {
        return Err("response.toolCalls: Too big: expected array to have <=32 items".into());
    }
    for name in ["promptTokens", "completionTokens", "durationMs"] {
        count(r, name, "response.")?;
    }
    if let Some(u) = r.get("usageReported")
        && !u.is_boolean()
    {
        return Err(missing("response.usageReported", "boolean", Some(u)));
    }
    if r.get("finishReason").is_some() {
        let reason = r["finishReason"]
            .as_str()
            .ok_or_else(|| missing("response.finishReason", "string", r.get("finishReason")))?;
        if reason.len() > 40
            || !reason
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_lowercase)
            || !reason
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
        {
            return Err("response.finishReason: Invalid string: must match pattern /^[a-z][a-z0-9_]{0,39}$/".into());
        }
    }
    keys(
        r,
        &[
            "content",
            "toolCalls",
            "promptTokens",
            "completionTokens",
            "durationMs",
            "usageReported",
            "finishReason",
        ],
        "response",
    )?;
    count(v, "latencyMs", "")?;
    keys(v, &["ok", "adapter", "response", "latencyMs"], "(root)")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn validates_optional_provider_fields_and_untrusted_usage() {
        let mut answer = json!({"ok":true,"adapter":{"id":"adapter","provider":"ollama","model":"model"},"response":{"content":"","toolCalls":[],"promptTokens":1,"completionTokens":0,"durationMs":1,"usageReported":true,"finishReason":"stop"},"latencyMs":3});
        assert!(validate(&answer).is_ok());
        for (value, msg) in [
            (json!(-1), "Too small: expected number to be >=0"),
            (json!(1.5), "Invalid input: expected int, received number"),
            (
                json!(100_000_001),
                "Too big: expected number to be <=100000000",
            ),
        ] {
            answer["response"]["promptTokens"] = value;
            assert_eq!(
                validate(&answer),
                Err(format!("response.promptTokens: {msg}"))
            );
        }
        assert_eq!(
            validate(&json!({})),
            Err("ok: Invalid discriminator value. Expected 'true' | 'false'".into())
        );
    }
}
