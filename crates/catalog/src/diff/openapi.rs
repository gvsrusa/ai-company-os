use super::*;
use Severity::{Breaking, Info, PotentiallyBreaking, Unknown};
use indexmap::{IndexMap, IndexSet};
use serde_json::json;

pub const VERSION: &str = "aicos-openapi-diff@1";
const COMPLEX: &[&str] = &[
    "oneOf",
    "anyOf",
    "allOf",
    "not",
    "discriminator",
    "additionalProperties",
    "patternProperties",
];

#[derive(Clone, Copy)]
struct Operation<'a> {
    path_parameters: Option<&'a Value>,
    op: &'a Value,
}

fn operations(doc: &Value) -> IndexMap<String, Operation<'_>> {
    let mut result = IndexMap::new();
    for (path, item) in map_entries(doc.get("paths")) {
        for method in [
            "get", "put", "post", "delete", "options", "head", "patch", "trace",
        ] {
            if let Some(op) = item.get(method).filter(|v| v.is_object()) {
                result.insert(
                    format!("{} {path}", method.to_uppercase()),
                    Operation {
                        path_parameters: item.get("parameters"),
                        op,
                    },
                );
            }
        }
    }
    result
}

fn parameters<'a>(doc: &'a Value, op: Operation<'a>) -> IndexMap<String, &'a Value> {
    let mut result = IndexMap::new();
    for node in [op.path_parameters, op.op.get("parameters")]
        .into_iter()
        .flat_map(list)
    {
        if let Some(p) = document::resolve(doc, node)
            && let (Some(name), Some(location)) = (p["name"].as_str(), p["in"].as_str())
        {
            result.insert(format!("{location}:{name}"), p);
        }
    }
    result
}
fn media_schema<'a>(doc: &'a Value, holder: Option<&'a Value>) -> Option<&'a Value> {
    let content = document::resolve(doc, holder?)?.get("content")?;
    content
        .get("application/json")
        .filter(|v| !v.is_null())
        .or_else(|| map_entries(Some(content)).first().map(|(_, v)| *v))?
        .get("schema")
}
fn required(schema: &Value) -> IndexSet<&str> {
    list(schema.get("required"))
        .iter()
        .filter_map(Value::as_str)
        .collect()
}
fn request_at(c: &mut Analysis, docs: Docs, nodes: Nodes, loc: &str, depth: usize) {
    if nodes[1].is_some() {
        c.compare("request", docs, nodes, loc, depth, request);
    }
}
fn response_at(c: &mut Analysis, docs: Docs, nodes: Nodes, loc: &str, depth: usize) {
    if nodes[0].is_some() {
        c.compare("response", docs, nodes, loc, depth, response);
    }
}

fn types_and_enums(c: &mut Analysis, a: &Value, b: &Value, loc: &str, request: bool) {
    if let (Some(x), Some(y)) = (type_of(a), type_of(b))
        && !x.is_empty()
        && !y.is_empty()
        && x != y
    {
        c.add(
            Breaking,
            if request {
                "request-type-changed"
            } else {
                "response-type-changed"
            },
            loc,
            format!("Type changed from {x} to {y}."),
        );
    }
    if let (Some(before), Some(after)) = (a["enum"].as_array(), b["enum"].as_array()) {
        c.collection(before.len() + after.len());
        let changed = if request {
            values_not_in(after, before)
        } else {
            values_not_in(before, after)
        };
        if !changed.is_empty() {
            let names = ordinary(&json!(changed));
            if request {
                c.add(
                    Breaking,
                    "request-enum-narrowed",
                    loc,
                    format!("Accepted values {names} were removed."),
                );
            } else {
                c.add(
                    PotentiallyBreaking,
                    "response-enum-widened",
                    loc,
                    format!("New enum values {names} may not be handled by consumers."),
                );
            }
        }
    }
}
fn composed(c: &mut Analysis, docs: Docs, a: &Value, b: &Value, loc: &str, request: bool) -> bool {
    if !COMPLEX
        .iter()
        .any(|k| a.get(*k).is_some() || b.get(*k).is_some())
    {
        return false;
    }
    if !c.same(docs, [Some(a), Some(b)], 0) {
        let msg = if request {
            "A composed request schema changed; compatibility cannot be decided automatically."
        } else {
            "A composed schema (oneOf/anyOf/allOf/additionalProperties) changed; compatibility cannot be decided automatically."
        };
        c.add(Unknown, "complex-schema-changed", loc, msg);
    }
    true
}
fn request(c: &mut Analysis, docs: Docs, nodes: Nodes, loc: &str, depth: usize) {
    let Some(b) = nodes[1].filter(|n| n.is_object()) else {
        return;
    };
    let Some(a) = nodes[0].filter(|n| n.is_object()) else {
        if !list(b.get("required")).is_empty() {
            c.add(
                Breaking,
                "request-body-required-added",
                loc,
                "A request body with required fields was added.",
            );
        }
        return;
    };
    if composed(c, docs, a, b, loc, true) {
        return;
    }
    types_and_enums(c, a, b, loc, true);
    let old = required(a);
    let new = list(b.get("required"));
    c.collection(old.len() + new.len());
    for property in new {
        if !property.as_str().is_some_and(|key| old.contains(key)) {
            let name = js_string(property);
            c.add(
                Breaking,
                "request-property-required",
                &format!("{loc}.{name}"),
                format!("Request property \"{name}\" is now required."),
            );
        }
    }
    let added = map_entries(b.get("properties"));
    c.collection(a["properties"].as_object().map_or(0, |o| o.len()) + added.len());
    for (name, child) in added {
        if let Some(old) = a["properties"].get(name) {
            request_at(
                c,
                docs,
                [Some(old), Some(child)],
                &format!("{loc}.{name}"),
                depth + 1,
            );
        }
    }
}
fn response(c: &mut Analysis, docs: Docs, nodes: Nodes, loc: &str, depth: usize) {
    let Some(a) = nodes[0].filter(|n| n.is_object()) else {
        return;
    };
    let Some(b) = nodes[1].filter(|n| n.is_object()) else {
        c.add(
            Breaking,
            "response-schema-removed",
            loc,
            "Response schema was removed or cannot be resolved.",
        );
        return;
    };
    if composed(c, docs, a, b, loc, false) {
        return;
    }
    types_and_enums(c, a, b, loc, false);
    let old = map_entries(a.get("properties"));
    c.collection(old.len() + b["properties"].as_object().map_or(0, |o| o.len()));
    for (name, field) in old {
        let child = format!("{loc}.{name}");
        if let Some(new) = b["properties"].get(name) {
            response_at(c, docs, [Some(field), Some(new)], &child, depth + 1);
        } else {
            c.add(
                Breaking,
                "response-property-removed",
                &child,
                format!("Response property \"{name}\" was removed."),
            );
        }
    }
    let old = required(a);
    let new = required(b);
    c.collection(old.len() + new.len());
    for name in old {
        if !new.contains(name)
            && (b["properties"].get(name).is_some() || a["properties"].get(name).is_none())
        {
            c.add(
                Breaking,
                "response-property-optional",
                &format!("{loc}.{name}"),
                format!("Response property \"{name}\" is no longer guaranteed to be present."),
            );
        }
    }
    if type_of(a).as_deref() == Some("array") && a["items"].is_object() {
        response_at(
            c,
            docs,
            [a.get("items"), b.get("items")],
            &format!("{loc}[]"),
            depth + 1,
        );
    }
}

pub fn diff(base: &Value, candidate: &Value) -> Report {
    let mut c = Analysis::default();
    if !base.is_object() || !candidate.is_object() {
        c.add(
            Unknown,
            "not-analysable",
            "#",
            "One of the documents is not an object.",
        );
        return c.report(VERSION);
    }
    let before = operations(base);
    let after = operations(candidate);
    let docs = [base, candidate];
    for (key, bop) in &before {
        let Some(cop) = after.get(key) else {
            c.add(
                Breaking,
                "operation-removed",
                key,
                format!("Operation {key} was removed."),
            );
            continue;
        };
        c.visits.clear();
        let old = parameters(base, *bop);
        let new = parameters(candidate, *cop);
        for (k, p) in &new {
            let at = format!("{key} {k}");
            if let Some(prior) = old.get(k) {
                if prior["required"] != true && p["required"] == true {
                    c.add(
                        Breaking,
                        "parameter-now-required",
                        &at,
                        format!("Parameter {k} became required."),
                    );
                }
                request_at(&mut c, docs, [prior.get("schema"), p.get("schema")], &at, 0);
            } else if p["required"] == true {
                c.add(
                    Breaking,
                    "parameter-required-added",
                    &at,
                    format!("New required parameter {k}."),
                );
            }
        }
        for k in old
            .keys()
            .filter(|k| k.starts_with("path:") && !new.contains_key(*k))
        {
            c.add(
                Breaking,
                "path-parameter-removed",
                &format!("{key} {k}"),
                format!("Path parameter {k} was removed."),
            );
        }
        request_at(
            &mut c,
            docs,
            [
                media_schema(base, bop.op.get("requestBody")),
                media_schema(candidate, cop.op.get("requestBody")),
            ],
            &format!("{key} body"),
            0,
        );
        for (status, old) in map_entries(bop.op.get("responses")) {
            let loc = format!("{key} {status}");
            if let Some(new) = cop.op["responses"].get(status) {
                response_at(
                    &mut c,
                    docs,
                    [
                        media_schema(base, Some(old)),
                        media_schema(candidate, Some(new)),
                    ],
                    &loc,
                    0,
                );
            } else if status.starts_with('2') {
                c.add(
                    Breaking,
                    "success-response-removed",
                    &loc,
                    format!("Success response {status} was removed."),
                );
            }
        }
    }
    for key in after.keys().filter(|k| !before.contains_key(*k)) {
        c.add(
            Info,
            "operation-added",
            key,
            format!("Operation {key} was added."),
        );
    }
    c.report(VERSION)
}
