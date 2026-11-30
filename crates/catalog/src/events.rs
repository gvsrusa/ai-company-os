//! Normalize AsyncAPI 2.x and 3.0 operations from the publishing application's perspective.
use crate::document::{pointer, resolve};
use aicos_js_json::collation::COLLATOR;
use indexmap::IndexMap;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;

#[derive(Serialize)]
pub struct Message<'a> {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<&'a Value>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Operation<'a> {
    pub key: String,
    pub action: &'static str,
    pub channel: &'a str,
    pub operation_id: Option<&'a str>,
    pub summary: Option<&'a str>,
    pub messages: Vec<Message<'a>>,
}

fn name(reference: &str) -> &str {
    reference.rsplit('/').next().unwrap_or_default()
}
fn message<'a>(doc: &'a Value, node: Option<&'a Value>, reference: Option<&str>) -> Message<'a> {
    let m = node.and_then(|v| resolve(doc, v));
    let name = m
        .and_then(|v| {
            v["name"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| v["messageId"].as_str().filter(|s| !s.is_empty()))
        })
        .or_else(|| reference.filter(|s| !s.is_empty()).map(name))
        .map(str::to_owned)
        .unwrap_or_else(|| {
            format!(
                "unnamed-{}",
                &crate::digest(m.unwrap_or(&Value::Null))[7..19]
            )
        });
    let payload = m.and_then(|m| m.get("payload"));
    let inner = payload
        .and_then(|p| resolve(doc, p))
        .filter(|p| p.get("schemaFormat").is_some())
        .and_then(|p| p.get("schema"));
    Message {
        name,
        payload: inner.or(payload),
    }
}
fn add<'a>(ops: &mut IndexMap<String, Operation<'a>>, op: Operation<'a>) {
    if let Some(old) = ops.get_mut(&op.key) {
        let mut seen: HashSet<_> = old.messages.iter().map(|m| m.name.clone()).collect();
        old.messages.extend(
            op.messages
                .into_iter()
                .filter(|m| seen.insert(m.name.clone())),
        );
    } else {
        ops.insert(op.key.clone(), op);
    }
}
pub fn operations(doc: &Value) -> Vec<Operation<'_>> {
    let Some(version) = doc["asyncapi"].as_str() else {
        return vec![];
    };
    let mut ops = IndexMap::new();
    if version.starts_with("2.") {
        for (channel, definition) in crate::document::map_entries(doc.get("channels")) {
            for (verb, action) in [("subscribe", "SEND"), ("publish", "RECEIVE")] {
                let Some(op) = definition.get(verb).filter(|o| o.is_object()) else {
                    continue;
                };
                let m = op.get("message");
                let group = m
                    .and_then(|m| resolve(doc, m))
                    .and_then(|m| m["oneOf"].as_array());
                let messages = group
                    .map(Vec::as_slice)
                    .unwrap_or_else(|| m.map(std::slice::from_ref).unwrap_or_default())
                    .iter()
                    .map(|node| message(doc, Some(node), node["$ref"].as_str()))
                    .collect();
                add(
                    &mut ops,
                    Operation {
                        key: format!("{action} {channel}"),
                        action,
                        channel,
                        operation_id: op["operationId"].as_str(),
                        summary: op["summary"].as_str(),
                        messages,
                    },
                );
            }
        }
    } else {
        for (id, op) in crate::document::map_entries(doc.get("operations")) {
            let Some(reference) = op["channel"]["$ref"].as_str() else {
                continue;
            };
            let Some(channel) = resolve(doc, &op["channel"]).filter(|c| c.is_object()) else {
                continue;
            };
            let address = channel["address"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| name(reference));
            let action = if op["action"] == "receive" {
                "RECEIVE"
            } else {
                "SEND"
            };
            let refs: Vec<String> = if let Some(list) = op["messages"].as_array() {
                list.iter()
                    .filter_map(|m| m["$ref"].as_str().map(str::to_owned))
                    .collect()
            } else {
                crate::document::map_entries(channel.get("messages"))
                    .iter()
                    .map(|(k, _)| {
                        format!(
                            "{reference}/messages/{}",
                            k.replace('~', "~0").replace('/', "~1")
                        )
                    })
                    .collect()
            };
            let messages = refs
                .iter()
                .map(|r| message(doc, pointer(doc, r), Some(r)))
                .collect();
            add(
                &mut ops,
                Operation {
                    key: format!("{action} {address}"),
                    action,
                    channel: address,
                    operation_id: Some(id),
                    summary: op["summary"].as_str().or_else(|| op["title"].as_str()),
                    messages,
                },
            );
        }
    }
    let mut out: Vec<_> = ops.into_values().collect();
    out.sort_by(|a, b| COLLATOR.compare(&a.key, &b.key));
    out
}
