//! Recognize publishable OpenAPI documents without external resources. During migration the
//! caller retains the historical parser for code-frame diagnostics and uncovered reference scopes.
mod references;
mod schema;
mod security;
mod servers;
use crate::document::map_entries;
use aicos_js_json::collation::COLLATOR;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

const METHODS: [&str; 8] = [
    "get", "put", "post", "delete", "options", "head", "patch", "trace",
];

pub fn operations(doc: &Value) -> Value {
    let mut ops = Vec::new();
    for (path, item) in map_entries(doc.get("paths")) {
        for method in METHODS {
            if let Some(operation) = item
                .get(method)
                .filter(|op| op.is_object() || op.is_array())
            {
                ops.push((path, method, operation));
            }
        }
    }
    ops.sort_by(|a, b| {
        COLLATOR
            .compare(a.0, b.0)
            .then_with(|| COLLATOR.compare(a.1, b.1))
    });
    Value::Array(
        ops.into_iter()
            .map(|(path, method, op)| {
                json!({
                    "method": method.to_ascii_uppercase(),
                    "path": path,
                    "operationId": op["operationId"].as_str(),
                    "summary": op["summary"].as_str(),
                })
            })
            .collect(),
    )
}

// The expensive part of reference expansion is output size, including strings and keys shared
// by many references. Stop before allocating an oversized expanded copy. The original parser
// can represent recursive/repeated references by identity.
fn snapshot(
    refs: &references::References<'_>,
    node: &Value,
    active: &mut HashSet<*const Value>,
    budget: &mut usize,
    depth: usize,
) -> Option<Value> {
    if depth >= 64 {
        return None;
    }
    *budget = budget.checked_sub(32)?;
    match node {
        Value::Object(map) => {
            if (map.contains_key("$dynamicRef") && !refs.known_dynamic_ref(node))
                || map.contains_key("$recursiveRef")
                || map.contains_key("__proto__")
                || ((map.contains_key("$id") || map.contains_key("$anchor"))
                    && !refs.is_schema(node))
            {
                return None;
            }
            if let Some(reference) = map.get("$ref") {
                if map.len() != 1 {
                    return None;
                }
                let target = refs.target(node, reference.as_str()?)?;
                let identity = target as *const Value;
                if !active.insert(identity) {
                    // The shape of the target is already being checked above this edge. Only
                    // schema-valued positions can be represented by a recursive Reference Object.
                    return (refs.is_schema(node)
                        && refs.is_schema(target)
                        && target.get("$ref").is_none())
                    .then(|| node.clone());
                }
                let copy = snapshot(refs, target, active, budget, depth + 1)?;
                active.remove(&identity);
                return Some(copy);
            }
            let mut copy = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                *budget = budget.checked_sub(k.len())?;
                copy.insert(k.clone(), snapshot(refs, v, active, budget, depth + 1)?);
            }
            Some(Value::Object(copy))
        }
        Value::Array(list) => Some(Value::Array(
            list.iter()
                .map(|child| snapshot(refs, child, active, budget, depth + 1))
                .collect::<Option<_>>()?,
        )),
        Value::String(s) => {
            *budget = budget.checked_sub(s.len())?;
            Some(node.clone())
        }
        _ => Some(node.clone()),
    }
}
fn media_schemas_valid(container: &Value) -> bool {
    map_entries(container.get("content"))
        .iter()
        .all(|(_, media)| array_schema_valid(&media["schema"]))
}
fn array_schema_valid(schema: &Value) -> bool {
    schema["type"] != "array"
        || schema
            .get("items")
            .is_some_and(|v| v.is_object() || v.is_array() || v == true)
}
fn parameters(holder: &Value) -> Option<HashMap<(&str, &str), &Value>> {
    let mut params = HashMap::new();
    for p in holder["parameters"].as_array().into_iter().flatten() {
        let key = (p["in"].as_str()?, p["name"].as_str()?);
        if params.insert(key, p).is_some() {
            return None;
        }
    }
    Some(params)
}
fn valid_operation(path: &str, item: &Value, op: &Value) -> bool {
    if !servers::valid(op) {
        return false;
    }
    let (Some(mut params), Some(overrides)) = (parameters(item), parameters(op)) else {
        return false;
    };
    params.extend(overrides);
    // Leave irregular path templates to the original parser. Every ordinary placeholder must
    // have a required path parameter, and every path parameter must name a placeholder.
    let mut placeholders = HashSet::new();
    let mut rest = path;
    while let Some((before, open)) = rest.split_once('{') {
        let Some((name, after)) = open.split_once('}') else {
            return false;
        };
        if before.contains('}') || name.is_empty() || name.contains(['{', '/']) {
            return false;
        }
        placeholders.insert(name);
        rest = after;
    }
    if rest.contains('}') {
        return false;
    }
    for ((location, name), param) in params {
        if location == "path" && (param["required"] != true || !placeholders.remove(name)) {
            return false;
        }
        if !array_schema_valid(&param["schema"]) || !media_schemas_valid(param) {
            return false;
        }
        if param.get("content").is_some()
            && param["content"].as_object().is_none_or(|m| m.len() != 1)
        {
            return false;
        }
    }
    placeholders.is_empty()
        && map_entries(op.get("responses")).iter().all(|(_, resp)| {
            media_schemas_valid(resp)
                && map_entries(resp.get("headers"))
                    .iter()
                    .all(|(_, h)| array_schema_valid(&h["schema"]) && media_schemas_valid(h))
        })
}
fn semantic_checks(doc: &Value, version31: bool, duplicates: &mut Vec<String>) -> bool {
    if !servers::valid(doc) || !security::valid(doc) {
        return false;
    }
    if !version31 {
        for (_, group) in map_entries(doc.get("components")) {
            if !group.is_object()
                || map_entries(Some(group)).iter().any(|(name, _)| {
                    name.is_empty()
                        || !name
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
                })
            {
                return false;
            }
        }
    }
    let mut operations = HashSet::new();
    for (path, item) in map_entries(doc.get("paths")) {
        if !path.starts_with('/') || !servers::valid(item) {
            return false;
        }
        for method in METHODS {
            if let Some(op) = item.get(method) {
                if !valid_operation(path, item, op) {
                    return false;
                }
                if let Some(id) = op["operationId"].as_str().filter(|s| !s.is_empty())
                    && !operations.insert(id)
                {
                    duplicates.push(format!(
                        "The operationId `{id}` is duplicated and must be made unique."
                    ));
                }
            }
        }
    }
    true
}

pub fn check(doc: &Value) -> Option<Value> {
    let errors = crate::document::preflight(doc, false);
    if !errors.is_empty() {
        return Some(json!({"ok":false,"errors":errors}));
    }
    recognized(doc)
}

/// A positive result includes validation of both the schema and cross-field constraints.
/// An inconclusive result delegates to the compatibility parser for its precise diagnostics.
fn recognized(doc: &Value) -> Option<Value> {
    let version = doc.get("openapi")?.as_str()?;
    let (prefix, patch) = version.rsplit_once('.')?;
    if patch.is_empty()
        || !patch.bytes().all(|b| b.is_ascii_digit())
        || !matches!(prefix, "3.0" | "3.1")
    {
        return None;
    }

    let mut budget = 2 * 1024 * 1024;
    let version31 = prefix == "3.1";
    let refs = references::References::new(doc, version31)?;
    let expanded = snapshot(&refs, doc, &mut HashSet::new(), &mut budget, 0)?;
    let mut duplicates = vec![];
    if !schema::valid(&expanded, version31)
        || !semantic_checks(&expanded, version31, &mut duplicates)
    {
        return None;
    }
    if duplicates.len() > 1 {
        // Aggregation and code-frame ordering are observable through the publish API.
        return None;
    }
    if !duplicates.is_empty() {
        return Some(json!({"ok":false,"errors":duplicates}));
    }
    if version31
        && ["paths", "webhooks", "components"]
            .iter()
            .all(|key| expanded[*key].as_object().is_none_or(|m| m.is_empty()))
    {
        return Some(
            json!({"ok":false,"errors":["OpenAPI 3.1 definitions must contain at least one entry in either `paths`, `webhooks`, or `components`."]}),
        );
    }
    let ops = operations(doc);
    if ops.as_array()?.len() > 2000 {
        return Some(json!({"ok":false,"errors":["too many operations (max 2000)"]}));
    }
    Some(
        json!({"ok":true,"title":doc["info"]["title"].as_str().unwrap_or_default(),"openapi":version,"operations":ops}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_each_schema_and_the_resolved_operation() {
        for version in ["3.0.3", "3.1.0"] {
            let mut doc = json!({"openapi":version,"info":{"title":"Example","version":"1"},"paths":{"/jobs/{id}":{
                "get":{"operationId":"getJob","parameters":[{"$ref":"#/components/parameters/JobId"}],"responses":{"200":{"description":"ok"}}}}},
                "components":{"parameters":{"JobId":{"name":"id","in":"path","required":true,"schema":{"type":"string"}}}}});
            assert_eq!(
                recognized(&doc).unwrap()["operations"][0]["operationId"],
                "getJob"
            );
            doc["components"]["parameters"]["JobId"]["required"] = json!(false);
            assert!(recognized(&doc).is_none());
        }
    }
    #[test]
    fn catches_duplicate_operations_and_defers_schema_diagnostics() {
        let mut doc = json!({"openapi":"3.1.0","info":{"title":"API","version":"1"},"paths":{"/a":{"get":{"operationId":"dup"}},"/b":{"post":{"operationId":"dup"}}}});
        assert_eq!(
            recognized(&doc).unwrap()["errors"][0],
            "The operationId `dup` is duplicated and must be made unique."
        );
        doc["paths"]["/b"]["post"]["operationId"] = json!("other");
        assert!(recognized(&doc).is_some());
        doc["info"]["bogus"] = json!(1);
        assert!(recognized(&doc).is_none());
        doc["info"].as_object_mut().unwrap().remove("bogus");
        doc["components"] = json!({"schemas":{"Tree":{"properties":{"child":{"$ref":"#/components/schemas/Tree"}}}}});
        assert!(recognized(&doc).is_some());
    }
}
