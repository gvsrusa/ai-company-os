//! Resolve snapshot references without accessing any external resources.
use aicos_js_json::stringify::array_index;
use percent_encoding::percent_decode_str;
use serde_json::Value;
use std::collections::HashSet;

const MAX_NESTING: usize = 64;
const MAX_LIST: usize = 5000;
const MAX_ERRORS: usize = 10;

pub fn pointer<'a>(doc: &'a Value, reference: &str) -> Option<&'a Value> {
    if reference == "#" {
        return Some(doc);
    }
    let mut node = doc;
    for token in reference.strip_prefix("#/")?.split('/') {
        let bytes = token.as_bytes();
        for (i, b) in bytes.iter().enumerate() {
            if *b == b'%'
                && !bytes
                    .get(i + 1..i + 3)
                    .is_some_and(|p| p.iter().all(u8::is_ascii_hexdigit))
            {
                return None;
            }
        }
        let key = percent_decode_str(token)
            .decode_utf8()
            .ok()?
            .replace("~1", "/")
            .replace("~0", "~");
        node = match node {
            Value::Array(items) if !key.is_empty() && key.bytes().all(|b| b.is_ascii_digit()) => {
                items.get(key.parse::<usize>().ok()?)?
            }
            Value::Object(fields) => fields.get(&key)?,
            _ => return None,
        };
    }
    Some(node)
}

pub fn resolve<'a>(doc: &'a Value, mut node: &'a Value) -> Option<&'a Value> {
    let mut visited = HashSet::new();
    while let Some(reference) = node.get("$ref").and_then(Value::as_str) {
        if !visited.insert(reference) {
            return None;
        }
        node = pointer(doc, reference)?;
    }
    Some(node)
}

pub(crate) fn map_entries(obj: Option<&Value>) -> Vec<(&String, &Value)> {
    let Some(fields) = obj.and_then(Value::as_object) else {
        return vec![];
    };
    let mut entries: Vec<_> = fields.iter().collect();
    entries.sort_by_key(|(k, _)| array_index(k));
    entries
}

fn children(node: &Value) -> Vec<(String, &Value)> {
    match node {
        Value::Array(items) => items
            .iter()
            .enumerate()
            .map(|(i, v)| (i.to_string(), v))
            .collect(),
        Value::Object(_) => map_entries(Some(node))
            .into_iter()
            .map(|(k, v)| (k.clone(), v))
            .collect(),
        _ => Vec::new(),
    }
}

/// Run size checks before following any references. The catalog reports size, external
/// references and dangling pointers in that order, with at most ten messages per class.
pub fn preflight(doc: &Value, check_dangling: bool) -> Vec<String> {
    let mut oversized = Vec::new();
    let mut stack = vec![(doc, "#".to_string(), 0)];
    while let Some((node, path, depth)) = stack.pop() {
        if !node.is_object() && !node.is_array() {
            continue;
        }
        if depth >= MAX_NESTING {
            return vec![format!(
                "contract is nested deeper than {MAX_NESTING} levels"
            )];
        }
        for (key, value) in children(node) {
            let at = format!("{path}/{key}");
            if matches!(key.as_str(), "required" | "enum")
                && value.as_array().is_some_and(|a| a.len() > MAX_LIST)
                && oversized.len() < MAX_ERRORS
            {
                oversized.push(format!(
                    "{at}: lists more than {MAX_LIST} values (the limit for enum and required)"
                ));
            }
            if value.is_array() || value.is_object() {
                stack.push((value, at, depth + 1));
            }
        }
    }
    if !oversized.is_empty() {
        return oversized;
    }
    let mut external = Vec::new();
    let mut dangling = Vec::new();
    let mut stack = vec![(doc, "#".to_string(), None::<String>)];
    while let Some((node, path, key)) = stack.pop() {
        if let (Some(k), Some(reference)) = (key.as_deref(), node.as_str())
            && matches!(k, "$ref" | "$dynamicRef" | "$recursiveRef")
        {
            let parent = path.rsplit_once('/').map_or("#", |(parent, _)| parent);
            if !reference.starts_with('#') {
                external.push(format!("external $ref not allowed ({parent}: {reference})"));
                if external.len() >= MAX_ERRORS {
                    return external;
                }
            } else if check_dangling
                && k == "$ref"
                && dangling.len() < MAX_ERRORS
                && pointer(doc, reference).is_none()
            {
                dangling.push(format!(
                    "$ref does not resolve in the document ({parent}: {reference})"
                ));
            }
        }
        for (key, value) in children(node).into_iter().rev() {
            if value.is_object()
                || value.is_array()
                || (value.is_string()
                    && matches!(key.as_str(), "$ref" | "$dynamicRef" | "$recursiveRef"))
            {
                stack.push((value, format!("{path}/{key}"), Some(key)));
            }
        }
    }
    if external.is_empty() {
        dangling
    } else {
        external
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn resolves_encoded_names_and_rejects_invalid_escapes_and_cycles() {
        let doc = json!({"a/b":{"~":["yes"]},"cycle":{"$ref":"#/cycle"}});
        assert_eq!(pointer(&doc, "#/a%7E1b/~0/00"), Some(&json!("yes")));
        for key in ["#/a%2", "#/%FF", "#/a/b", "#anchor"] {
            assert!(pointer(&doc, key).is_none());
        }
        assert!(resolve(&doc, &doc["cycle"]).is_none());
    }
    #[test]
    fn external_references_take_precedence_over_dangling_ones() {
        let doc = json!({"a":{"$ref":"#/missing"},"b":[{"$recursiveRef":"elsewhere"}]});
        assert_eq!(
            preflight(&doc, true),
            ["external $ref not allowed (#/b/0: elsewhere)"]
        );
        assert!(preflight(&doc["a"], false).is_empty());
        assert_eq!(
            preflight(&doc["a"], true),
            ["$ref does not resolve in the document (#: #/missing)"]
        );
    }
}
