//! Validate the self-contained AsyncAPI profiles used for publication and impact analysis.
mod shape;
use crate::{
    document::{map_entries, preflight},
    event_schema, events,
};
use aicos_js_json::stringify::ordinary;
use serde_json::{Value, json};

#[derive(Clone, Copy)]
enum Rule {
    Any,
    String,
    NullableString,
    LocalRef,
    Format,
    Name(usize),
    Text,
    Action,
    Schema,
    MultiFormat,
    Object(shape::Fields),
    Strict(shape::Fields),
    Required(&'static Rule),
    Record(&'static Rule),
    List(&'static Rule),
    NonEmptyList(&'static Rule),
    ReferenceOr(&'static Rule),
    OneOfMessage,
}
#[derive(Default)]
struct Check {
    path: Vec<String>,
    errors: Vec<String>,
}
impl Check {
    fn issue(&mut self, msg: impl Into<String>) {
        if self.errors.len() >= 20 {
            return;
        }
        let msg = msg.into();
        self.errors.push(if self.path.is_empty() {
            msg
        } else {
            format!("{}: {msg}", self.path.join("."))
        });
    }
    fn expected(&mut self, name: &str, v: Option<&Value>) -> bool {
        let actual = match v {
            None => "undefined",
            Some(Value::Null) => "null",
            Some(Value::Bool(_)) => "boolean",
            Some(Value::String(_)) => "string",
            Some(Value::Array(_)) => "array",
            Some(Value::Object(_)) => "object",
            Some(Value::Number(_)) => "number",
        };
        self.issue(format!("Invalid input: expected {name}, received {actual}"));
        false
    }
    fn at(&mut self, key: &str, rule: Rule, v: Option<&Value>) -> bool {
        self.path.push(key.to_owned());
        let valid_type = self.check(rule, v);
        self.path.pop();
        valid_type
    }
    fn fields(&mut self, fields: shape::Fields, v: Option<&Value>, strict: bool) -> bool {
        if !v.is_some_and(Value::is_object) {
            return self.expected("object", v);
        }
        let mut valid_types = true;
        for &(key, rule) in fields {
            let input = v.and_then(|v| v.get(key));
            if input.is_some() || matches!(rule, Rule::Required(_)) {
                valid_types &= self.at(key, rule, input);
            }
        }
        if !valid_types && !strict {
            return false;
        }
        let unknown = map_entries(v)
            .into_iter()
            .map(|(key, _)| key.as_str())
            .filter(|key| !fields.iter().any(|(k, _)| k == key));
        if strict {
            let unknown: Vec<_> = unknown.map(|k| format!("\"{k}\"")).collect();
            if !unknown.is_empty() {
                let label = if unknown.len() == 1 { "key" } else { "keys" };
                self.issue(format!("Unrecognized {label}: {}", unknown.join(", ")));
                return false;
            }
        } else {
            for key in unknown.filter(|k| !k.starts_with("x-") && !prototype_key(k)) {
                self.path.push(key.into());
                self.issue(format!("unknown field \"{key}\""));
                self.path.pop();
            }
        }
        valid_types
    }
    // Return whether the value has the required type. Object refinements run only after their
    // typed children parse. Ref-or-schema unions forward their nested diagnostics as refinements.
    fn check(&mut self, rule: Rule, v: Option<&Value>) -> bool {
        use Rule::*;
        match rule {
            Any => {}
            Required(r) => return self.check(*r, v),
            NullableString if v.is_some_and(Value::is_null) => {}
            String | NullableString | Format | LocalRef | Name(_) | Text => {
                let Some(s) = v.and_then(Value::as_str) else {
                    self.expected("string", v);
                    if let Some(a) = v.and_then(Value::as_array) {
                        let limit = match rule {
                            Name(n) => Some(n),
                            Text => Some(10000),
                            _ => None,
                        };
                        if matches!(rule, Name(_)) && a.is_empty() {
                            self.issue("Too small: expected array to have >=1 items");
                        }
                        if let Some(n) = limit.filter(|n| a.len() > *n) {
                            self.issue(format!("Too big: expected array to have <={n} items"));
                        }
                    }
                    return false;
                };
                match rule {
                    LocalRef if !s.starts_with('#') => {
                        self.issue("Invalid string: must start with \"#\"")
                    }
                    Format
                        if !s.starts_with("application/vnd.aai.asyncapi")
                            && !s.starts_with("application/schema+json") =>
                    {
                        self.issue("only JSON Schema payloads are supported (schemaFormat)")
                    }
                    Name(_) if s.is_empty() => {
                        self.issue("Too small: expected string to have >=1 characters")
                    }
                    Name(n) if s.encode_utf16().count() > n => {
                        self.issue(format!("Too big: expected string to have <={n} characters"))
                    }
                    Text if s.encode_utf16().count() > 10000 => {
                        self.issue("Too big: expected string to have <=10000 characters")
                    }
                    _ => {}
                }
            }
            Action => {
                if !matches!(v.and_then(Value::as_str), Some("send" | "receive")) {
                    self.issue("Invalid option: expected one of \"send\"|\"receive\"");
                    return false;
                }
            }
            Object(fields) | Strict(fields) => {
                return self.fields(fields, v, matches!(rule, Strict(_)));
            }
            Record(r) => {
                if !v.is_some_and(Value::is_object) {
                    return self.expected("record", v);
                }
                let mut valid = true;
                for (k, val) in map_entries(v) {
                    if k != "__proto__" {
                        valid &= self.at(k, *r, Some(val));
                    }
                }
                return valid;
            }
            List(r) | NonEmptyList(r) => {
                let Some(items) = v.and_then(Value::as_array) else {
                    self.expected("array", v);
                    if matches!(rule, NonEmptyList(_)) && v.and_then(Value::as_str) == Some("") {
                        self.issue("Too small: expected string to have >=1 characters");
                    }
                    return false;
                };
                let mut valid = true;
                if matches!(rule, NonEmptyList(_)) && items.is_empty() {
                    self.issue("Too small: expected array to have >=1 items");
                }
                for (i, item) in items.iter().enumerate() {
                    valid &= self.at(&i.to_string(), *r, Some(item));
                }
                return valid;
            }
            ReferenceOr(r) => {
                self.check(
                    if v.and_then(|n| n.get("$ref")).is_some() {
                        shape::REFERENCE
                    } else {
                        *r
                    },
                    v,
                );
            }
            Schema => {
                let path_len = self.path.len();
                if let Some(v) = v {
                    for issue in event_schema::structure(v) {
                        self.path.extend(issue.path.iter().map(|key| {
                            key.as_str()
                                .map(str::to_owned)
                                .unwrap_or_else(|| key.to_string())
                        }));
                        self.issue(issue.message);
                        self.path.truncate(path_len);
                    }
                } else {
                    self.issue("must be a JSON Schema (an object or a boolean)");
                }
            }
            MultiFormat => {
                if v.and_then(|n| n.get("schemaFormat")).is_some() {
                    self.fields(
                        &[("schemaFormat", Format), ("schema", Required(&Schema))],
                        v,
                        true,
                    );
                } else {
                    self.check(Schema, v);
                }
            }
            OneOfMessage => {
                if v.and_then(|n| n.get("oneOf")).is_some() {
                    self.fields(&[("oneOf", NonEmptyList(&shape::MESSAGE2))], v, true);
                } else {
                    self.check(shape::MESSAGE2, v);
                }
            }
        }
        true
    }
}
fn prototype_key(key: &str) -> bool {
    matches!(
        key,
        "__proto__"
            | "constructor"
            | "hasOwnProperty"
            | "isPrototypeOf"
            | "propertyIsEnumerable"
            | "toLocaleString"
            | "toString"
            | "valueOf"
            | "__defineGetter__"
            | "__defineSetter__"
            | "__lookupGetter__"
            | "__lookupSetter__"
    )
}
fn version_shape(v: &str) -> Option<Rule> {
    let (prefix, patch) = v.rsplit_once('.')?;
    if patch.is_empty() || !patch.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    match prefix {
        "2.0" | "2.1" | "2.2" | "2.3" | "2.4" | "2.5" | "2.6" => Some(shape::DOC2),
        "3.0" => Some(shape::DOC3),
        _ => None,
    }
}
pub fn validate(doc: &Value) -> Value {
    let failed = |errors: Vec<String>| json!({"ok":false,"errors":errors});
    if !doc.is_object() {
        return failed(vec!["contract must be a JSON object".into()]);
    }
    let mut errors = preflight(doc, true);
    if !errors.is_empty() {
        return failed(errors);
    }
    let Some(rule) = doc["asyncapi"].as_str().and_then(version_shape) else {
        return failed(vec![format!(
            "unsupported AsyncAPI version {}: only 2.0–2.6 and 3.0 JSON documents are supported",
            ordinary(&doc["asyncapi"])
        )]);
    };
    let mut c = Check::default();
    c.check(rule, Some(doc));
    if !c.errors.is_empty() {
        return failed(c.errors);
    }
    for (id, op) in map_entries(doc.get("operations")) {
        let channel = op["channel"]["$ref"]
            .as_str()
            .and_then(|r| r.strip_prefix("#/channels/"));
        if !channel.is_some_and(|r| !r.is_empty() && !r.contains('/')) {
            errors.push(format!(
                "operations.{id}.channel: must reference a channel under #/channels"
            ));
        }
    }
    let operations = events::operations(doc);
    for op in &operations {
        if !(1..=300).contains(&op.channel.encode_utf16().count())
            || op.channel.encode_utf16().any(aicos_js_json::is_space)
        {
            errors.push(format!(
                "channel {}: must be 1–300 characters, no spaces",
                json!(op.channel)
            ));
        }
    }
    if operations.is_empty() {
        errors.push("the document declares no operations".into());
    }
    if !errors.is_empty() {
        errors.truncate(20);
        return failed(errors);
    }
    if operations.len() > 2000 {
        return failed(vec!["too many operations (max 2000)".into()]);
    }
    let summary: Vec<_> = operations.into_iter().map(|op| {
        json!({"method": op.action, "path": op.channel, "operationId": op.operation_id, "summary": op.summary})
    }).collect();
    json!({"ok":true,"protocol":"asyncapi","specVersion":doc["asyncapi"],"title":doc["info"]["title"],"operations":summary})
}
