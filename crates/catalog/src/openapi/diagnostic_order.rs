//! Follow AJV's vocabulary order through the pinned schemas. Structural validators can
//! emit the same errors in different orders, which affects the public choice of diagnostics.
use jsonschema::error::ValidationError;
use serde_json::Value;

fn tokens(path: &str) -> impl Iterator<Item = String> + '_ {
    path.split('/')
        .skip(1)
        .map(|s| s.replace("~1", "/").replace("~0", "~"))
}
fn position(v: &Value, key: &str) -> usize {
    if v.is_array() {
        return key.parse().unwrap_or(0);
    }
    super::map_entries(Some(v))
        .iter()
        .position(|(k, _)| *k == key)
        .unwrap_or(0)
}
fn next(
    data: &mut &Value,
    instance: &mut impl Iterator<Item = String>,
    out: &mut Vec<usize>,
    rank: bool,
) {
    if let Some(key) = instance.next() {
        if rank {
            out.push(position(data, &key));
        }
        *data = data
            .get(&key)
            .or_else(|| data.as_array()?.get(key.parse::<usize>().ok()?))
            .unwrap_or(&Value::Null);
    }
}
fn priority(k: &str) -> usize {
    match k {
        "$ref" | "$dynamicRef" => 1,
        "const" => 2,
        "enum" => 3,
        "not" => 4,
        "anyOf" => 5,
        "oneOf" => 6,
        "allOf" => 7,
        "if" | "then" | "else" => 8,
        "type" => 10,
        "maximum" => 11,
        "minimum" => 12,
        "exclusiveMaximum" => 13,
        "exclusiveMinimum" => 14,
        "pattern" => 15,
        "maxItems" | "maxProperties" => 16,
        "minItems" | "minProperties" => 17,
        "uniqueItems" | "required" => 18,
        "propertyNames" => 19,
        "items" | "additionalProperties" => 20,
        "properties" => 21,
        "patternProperties" => 22,
        "dependentSchemas" => 23,
        "unevaluatedProperties" => 24,
        _ => 25,
    }
}
fn standalone_type(schema: &Value) -> bool {
    let rules: &[&str] = match schema["type"].as_str() {
        Some("string") => &["pattern", "format", "minLength", "maxLength"],
        Some("object") => &[
            "propertyNames",
            "additionalProperties",
            "dependentSchemas",
            "properties",
            "patternProperties",
            "minProperties",
            "maxProperties",
            "required",
            "unevaluatedProperties",
        ],
        Some("array") => &["items", "uniqueItems", "minItems", "maxItems"],
        Some("number" | "integer") => &[
            "maximum",
            "exclusiveMaximum",
            "minimum",
            "exclusiveMinimum",
            "multipleOf",
        ],
        _ => &[],
    };
    !rules.iter().any(|k| schema.get(*k).is_some())
}
pub(super) fn order<'a>(
    schema: &'a Value,
    mut doc: &Value,
    e: &ValidationError<'_>,
) -> (Vec<usize>, &'a Value) {
    let ep = e.evaluation_path();
    let mut keys = tokens(ep.as_str()).peekable();
    let mut at = schema;
    let mut out = vec![];
    let mut instance = tokens(e.instance_path().as_str());
    while let Some(k) = keys.next() {
        out.push(if k == "type" && standalone_type(at) {
            0
        } else {
            priority(&k)
        });
        match k.as_str() {
            "$ref" | "$dynamicRef" => {
                if let Some(reference) = at[k]
                    .as_str()
                    .and_then(|r| r.strip_prefix('#'))
                    .and_then(|p| schema.pointer(p))
                {
                    at = reference;
                }
            }
            "oneOf" | "anyOf" | "allOf" => {
                at = &at[&k];
                if let Some(index) = keys.next().and_then(|s| s.parse::<usize>().ok()) {
                    out.push(index);
                    at = &at[index];
                } else {
                    out.push(usize::MAX);
                }
            }
            "properties" | "patternProperties" | "dependentSchemas" => {
                at = &at[&k];
                if let Some(name) = keys.next() {
                    out.push(position(at, &name));
                    at = &at[name];
                    if k != "dependentSchemas" {
                        next(&mut doc, &mut instance, &mut out, k == "patternProperties");
                    }
                }
            }
            "items" | "additionalProperties" => {
                at = &at[&k];
                next(&mut doc, &mut instance, &mut out, true);
            }
            _ => {
                at = &at[&k];
            }
        }
    }
    if let jsonschema::error::ValidationErrorKind::Required { property } = e.kind() {
        out.push(
            at.as_array()
                .and_then(|a| a.iter().position(|v| v == property))
                .unwrap_or(0),
        );
    }
    (out, at)
}
