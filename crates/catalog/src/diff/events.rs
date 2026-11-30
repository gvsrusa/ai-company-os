use super::*;
use crate::events::{Message, Operation, operations};
use Severity::{Breaking, Info, PotentiallyBreaking, Unknown};
use indexmap::IndexSet;
use serde_json::json;

pub const VERSION: &str = "aicos-event-diff@1";
const UNMODELLED: &[&str] = &[
    "oneOf",
    "anyOf",
    "allOf",
    "not",
    "if",
    "then",
    "else",
    "dependentSchemas",
    "dependentRequired",
    "patternProperties",
    "propertyNames",
    "unevaluatedProperties",
    "unevaluatedItems",
    "prefixItems",
    "contains",
    "$dynamicRef",
    "$recursiveRef",
    "discriminator",
];

fn unmodelled(c: &mut Analysis, docs: Docs, a: &Value, b: &Value, loc: &str) -> bool {
    if a.is_boolean() || b.is_boolean() {
        if a != b {
            c.add(
                Unknown,
                "event-boolean-schema-changed",
                loc,
                "A boolean schema changed; compatibility cannot be decided automatically.",
            );
        }
        return true;
    }
    if !a.is_object() || !b.is_object() {
        return true;
    }
    let extra = !c.same(
        docs,
        [a.get("additionalProperties"), b.get("additionalProperties")],
        0,
    );
    if extra
        || UNMODELLED
            .iter()
            .any(|k| a.get(*k).is_some() || b.get(*k).is_some())
    {
        if !c.same(docs, [Some(a), Some(b)], 0) {
            c.add(Unknown,"event-composed-schema-changed",loc,"A composed or unmodelled schema construct (oneOf/anyOf/allOf/if/additionalProperties/…) changed; compatibility cannot be decided automatically.");
        }
        return true;
    }
    false
}

fn allowed(schema: &Value) -> Option<&[Value]> {
    schema["enum"]
        .as_array()
        .map(Vec::as_slice)
        .or_else(|| schema.get("const").map(std::slice::from_ref))
}
fn required_names(schema: &Value) -> IndexSet<&str> {
    list(schema.get("required"))
        .iter()
        .filter_map(Value::as_str)
        .collect()
}
fn read_at(c: &mut Analysis, docs: Docs, nodes: Nodes, loc: &str, depth: usize) {
    if nodes[0].is_some() {
        c.compare("read", docs, nodes, loc, depth, read);
    }
}
fn write_at(c: &mut Analysis, docs: Docs, nodes: Nodes, loc: &str, depth: usize) {
    if nodes[1].is_some() {
        c.compare("write", docs, nodes, loc, depth, write);
    }
}

fn read(c: &mut Analysis, docs: Docs, nodes: Nodes, loc: &str, depth: usize) {
    let Some(a) = nodes[0] else {
        return;
    };
    let Some(b) = nodes[1] else {
        c.add(
            Breaking,
            "event-payload-removed",
            loc,
            "The payload schema was removed or cannot be resolved.",
        );
        return;
    };
    if unmodelled(c, docs, a, b, loc) {
        return;
    }
    let ta = type_of(a);
    let tb = type_of(b);
    if let Some(old) = ta.as_deref().filter(|s| !s.is_empty()) {
        match tb.as_deref().filter(|s| !s.is_empty()) {
            Some(new) if old != new => c.add(
                Breaking,
                "event-field-type-changed",
                loc,
                format!("Type changed from {old} to {new}."),
            ),
            None => c.add(
                PotentiallyBreaking,
                "event-type-unconstrained",
                loc,
                format!("The value is no longer guaranteed to be {old}."),
            ),
            _ => {}
        }
    }
    if let Some(old) = allowed(a) {
        if let Some(new) = allowed(b) {
            c.collection(old.len() + new.len());
            let added = values_not_in(old, new);
            if !added.is_empty() {
                c.add(
                    PotentiallyBreaking,
                    "event-enum-widened",
                    loc,
                    format!(
                        "New values {} may not be handled by consumers.",
                        ordinary(&json!(added))
                    ),
                );
            }
        } else {
            c.add(PotentiallyBreaking,"event-enum-widened",loc,"The allowed values are no longer restricted; consumers may receive values they do not handle.");
        }
    }
    let old = map_entries(a.get("properties"));
    let new = map_entries(b.get("properties"));
    c.collection(old.len() + new.len());
    let req = required_names(a);
    let next = required_names(b);
    c.collection(req.len() + next.len());
    for (k, field) in old {
        let at = format!("{loc}.{k}");
        if let Some(n) = b["properties"].get(k) {
            if req.contains(k.as_str()) && !next.contains(k.as_str()) {
                c.add(
                    Breaking,
                    "event-field-optional",
                    &at,
                    format!("Field \"{k}\" is no longer guaranteed to be present."),
                );
            }
            read_at(c, docs, [Some(field), Some(n)], &at, depth + 1);
        } else {
            c.add(
                Breaking,
                "event-field-removed",
                &at,
                format!("Field \"{k}\" is no longer sent."),
            );
        }
    }
    for k in req {
        if a["properties"].get(k).is_none() && !next.contains(k) {
            c.add(
                Breaking,
                "event-field-optional",
                &format!("{loc}.{k}"),
                format!("Field \"{k}\" is no longer guaranteed to be present."),
            );
        }
    }
    for (k, _) in new {
        if a["properties"].get(k).is_none() {
            let at = format!("{loc}.{k}");
            if next.contains(k.as_str()) {
                c.add(Info,"event-required-field-added",&at,format!("New required field \"{k}\": the producer must send it; consumers may ignore it."));
            } else {
                c.add(
                    Info,
                    "event-field-added",
                    &at,
                    format!("New optional field \"{k}\"."),
                );
            }
        }
    }
    if ta.as_deref() == Some("array") || tb.as_deref() == Some("array") {
        read_at(
            c,
            docs,
            [a.get("items"), b.get("items")],
            &format!("{loc}[]"),
            depth + 1,
        );
    }
}

fn write(c: &mut Analysis, docs: Docs, nodes: Nodes, loc: &str, depth: usize) {
    let Some(b) = nodes[1] else {
        return;
    };
    let Some(a) = nodes[0] else {
        if !list(b.get("required")).is_empty() {
            c.add(
                Breaking,
                "event-payload-required-added",
                loc,
                "A payload with required fields was added.",
            );
        }
        return;
    };
    if unmodelled(c, docs, a, b, loc) {
        return;
    }
    let ta = type_of(a);
    let tb = type_of(b);
    if let Some(new) = tb.as_deref().filter(|s| !s.is_empty())
        && ta.as_deref() != Some(new)
    {
        c.add(
            Breaking,
            "event-field-type-changed",
            loc,
            format!(
                "Type changed from {} to {new}.",
                ta.as_deref().unwrap_or("any")
            ),
        );
    }
    if let Some(new) = allowed(b) {
        let old = allowed(a);
        c.collection(new.len() + old.map_or(0, |a| a.len()));
        if let Some(old) = old {
            let removed = values_not_in(new, old);
            if !removed.is_empty() {
                c.add(
                    Breaking,
                    "event-enum-narrowed",
                    loc,
                    format!(
                        "Accepted values {} were removed.",
                        ordinary(&json!(removed))
                    ),
                );
            }
        } else {
            c.add(
                Breaking,
                "event-enum-narrowed",
                loc,
                "The accepted values are now restricted.",
            );
        }
    }
    let old = required_names(a);
    let new = list(b.get("required"));
    c.collection(old.len() + new.len());
    for p in new {
        if !p.as_str().is_some_and(|s| old.contains(s)) {
            let k = js_string(p);
            c.add(
                Breaking,
                "event-field-required",
                &format!("{loc}.{k}"),
                format!("Field \"{k}\" must now be sent."),
            );
        }
    }
    let props = map_entries(b.get("properties"));
    c.collection(props.len() + a["properties"].as_object().map_or(0, |a| a.len()));
    for (k, v) in props {
        if let Some(old) = a["properties"].get(k) {
            write_at(
                c,
                docs,
                [Some(old), Some(v)],
                &format!("{loc}.{k}"),
                depth + 1,
            );
        }
    }
    if tb.as_deref() == Some("array") {
        write_at(
            c,
            docs,
            [a.get("items"), b.get("items")],
            &format!("{loc}[]"),
            depth + 1,
        );
    }
}

fn event(doc: &Value) -> Operation<'_> {
    let channel = doc["title"].as_str().unwrap_or_default();
    Operation {
        key: format!("EVENT {channel}"),
        action: "SEND",
        channel,
        operation_id: None,
        summary: None,
        messages: vec![Message {
            name: "payload".into(),
            payload: Some(doc),
        }],
    }
}
pub fn diff(base: &Value, candidate: &Value, asyncapi: bool) -> Report {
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
    let ops = |doc| {
        if asyncapi {
            operations(doc)
        } else {
            vec![event(doc)]
        }
    };
    let old = ops(base);
    let new = ops(candidate);
    let current: HashMap<_, _> = new.iter().map(|op| (op.key.as_str(), op)).collect();
    let docs = [base, candidate];
    for op in &old {
        let Some(cop) = current.get(op.key.as_str()) else {
            c.add(
                Breaking,
                "operation-removed",
                &op.key,
                format!("Operation {} was removed.", op.key),
            );
            continue;
        };
        let sends = op.action == "SEND";
        let channel = op.channel;
        let messages: HashMap<_, _> = cop.messages.iter().map(|m| (m.name.as_str(), m)).collect();
        for m in &op.messages {
            let name = &m.name;
            let at = format!("{} {name}", op.key);
            let Some(n) = messages.get(name.as_str()) else {
                let action = if sends { "sent" } else { "accepted" };
                c.add(
                    Breaking,
                    "event-message-removed",
                    &at,
                    format!("Message {name} is no longer {action} on {channel}."),
                );
                continue;
            };
            c.visits.clear();
            if sends {
                read_at(&mut c, docs, [m.payload, n.payload], &at, 0);
            } else {
                write_at(&mut c, docs, [m.payload, n.payload], &at, 0);
            }
        }
        let previous: HashSet<_> = op.messages.iter().map(|m| &m.name).collect();
        for n in &cop.messages {
            if !previous.contains(&n.name) {
                let name = &n.name;
                let at = format!("{} {name}", op.key);
                if sends {
                    c.add(
                        PotentiallyBreaking,
                        "event-message-added",
                        &at,
                        format!("New message {name} on {channel} may not be handled by consumers."),
                    );
                } else {
                    c.add(
                        Info,
                        "event-message-added",
                        &at,
                        format!("Message {name} is now also accepted on {channel}."),
                    );
                }
            }
        }
    }
    let previous: HashSet<_> = old.iter().map(|o| &o.key).collect();
    for op in &new {
        if !previous.contains(&op.key) {
            c.add(
                Info,
                "operation-added",
                &op.key,
                format!("Operation {} was added.", op.key),
            );
        }
    }
    c.report(VERSION)
}
