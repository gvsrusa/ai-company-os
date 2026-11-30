//! The structural JSON Schema vocabulary used by the event catalog and its compatibility checks.
use aicos_js_json::stringify::array_index;
use serde::Serialize;
use serde_json::{Value, json, value::RawValue};

pub const DRAFT: &str = "https://json-schema.org/draft/2020-12/schema";
const TYPES: &[&str] = &[
    "null", "boolean", "object", "array", "number", "integer", "string",
];

#[derive(Serialize)]
pub struct Issue {
    pub path: Vec<Value>,
    pub message: String,
}

impl Issue {
    fn formatted(&self) -> String {
        let path = self
            .path
            .iter()
            .map(|part| match part.as_str() {
                Some(s) => s.to_owned(),
                None => part.to_string(),
            })
            .collect::<Vec<_>>()
            .join(".");
        if self.path.is_empty() {
            self.message.clone()
        } else {
            format!("{path}: {}", self.message)
        }
    }
}

#[derive(Default)]
struct Check {
    path: Vec<Value>,
    issues: Vec<Issue>,
}

impl Check {
    fn issue(&mut self, msg: impl Into<String>) {
        self.issues.push(Issue {
            path: self.path.clone(),
            message: msg.into(),
        });
    }

    fn expected(&mut self, expected: &str, v: &Value) {
        let actual = match v {
            Value::Null => "null",
            Value::Bool(_) => "boolean",
            Value::Number(_) => "number",
            Value::String(_) => "string",
            Value::Array(_) => "array",
            Value::Object(_) => "object",
        };
        self.issue(format!(
            "Invalid input: expected {expected}, received {actual}"
        ));
    }

    fn string(&mut self, v: &Value) {
        if !v.is_string() {
            self.expected("string", v);
        }
    }

    fn schema(&mut self, v: &Value) {
        if v.is_boolean() {
            return;
        }
        let Some(fields) = v.as_object() else {
            self.issue("must be a JSON Schema (an object or a boolean)");
            return;
        };
        // The order is visible when a single document has several invalid fields.
        for key in [
            "$schema",
            "$id",
            "$ref",
            "$defs",
            "definitions",
            "type",
            "properties",
            "required",
            "items",
            "prefixItems",
            "additionalProperties",
            "patternProperties",
            "enum",
            "allOf",
            "anyOf",
            "oneOf",
            "not",
            "title",
            "description",
            "format",
        ] {
            let Some(val) = fields.get(key) else {
                continue;
            };
            self.path.push(json!(key));
            match key {
                "$schema" | "$id" | "$ref" | "title" | "description" | "format" => self.string(val),
                "$defs" | "definitions" | "properties" | "patternProperties" => {
                    if let Some(map) = val.as_object() {
                        let mut entries = map.iter().collect::<Vec<_>>();
                        entries.sort_by_key(|(key, _)| array_index(key));
                        for (name, child) in entries {
                            self.path.push(json!(name));
                            self.schema(child);
                            self.path.pop();
                        }
                    } else {
                        self.expected("record", val);
                    }
                }
                "type" => {
                    let valid = |v: &Value| v.as_str().is_some_and(|s| TYPES.contains(&s));
                    match val.as_array() {
                        Some(a) if a.is_empty() => {
                            self.issue("Too small: expected array to have >=1 items")
                        }
                        Some(a) if a.iter().all(valid) => {}
                        _ if valid(val) => {}
                        _ => self.issue("Invalid input"),
                    }
                }
                "items" | "additionalProperties" | "not" => self.schema(val),
                _ => {
                    if let Some(list) = val.as_array() {
                        if matches!(key, "allOf" | "anyOf" | "oneOf") && list.is_empty() {
                            self.issue("Too small: expected array to have >=1 items");
                        }
                        if key != "enum" {
                            for (i, child) in list.iter().enumerate() {
                                self.path.push(json!(i));
                                if key == "required" {
                                    self.string(child);
                                } else {
                                    self.schema(child);
                                }
                                self.path.pop();
                            }
                        }
                    } else {
                        self.expected("array", val);
                    }
                }
            }
            self.path.pop();
        }
    }
}

pub fn structure(doc: &Value) -> Vec<Issue> {
    let mut check = Check::default();
    check.schema(doc);
    check.issues
}

/// Serialize the result at the protocol boundary. An event description is limited in UTF-16
/// units and its last unit can be half of a surrogate pair, as in existing published versions.
pub fn validate(doc: &Value) -> String {
    let failed = |errors: Vec<String>| json!({"ok":false, "errors":errors}).to_string();
    if !doc.is_object() {
        return failed(vec!["contract must be a JSON object".into()]);
    }
    let errors = crate::document::preflight(doc, true);
    if !errors.is_empty() {
        return failed(errors);
    }
    if !doc["$schema"]
        .as_str()
        .is_some_and(|s| s.strip_suffix('#').unwrap_or(s) == DRAFT)
    {
        return failed(vec![format!(
            "$schema must be \"{DRAFT}\" (only JSON Schema Draft 2020-12)"
        )]);
    }
    let issues = structure(doc);
    if !issues.is_empty() {
        return failed(issues.iter().take(20).map(Issue::formatted).collect());
    }
    let title = doc["title"].as_str().unwrap_or_default();
    if title.len() > 200
        || !title
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        || !title
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    {
        return failed(vec![r#"title must name the event (letters, digits, ".", "_", ":", "-"; at most 200 characters), e.g. "orders.order-created""#.into()]);
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Operation<'a> {
        method: &'a str,
        path: &'a str,
        operation_id: Option<String>,
        summary: Option<Box<RawValue>>,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Checked<'a> {
        ok: bool,
        protocol: &'a str,
        spec_version: &'a str,
        title: &'a str,
        operations: [Operation<'a>; 1],
    }
    let summary = doc["description"].as_str().map(|s| {
        let units = s.encode_utf16().take(300).collect::<Vec<_>>();
        RawValue::from_string(aicos_js_json::quote_units(&units)).expect("quoted JSON string")
    });
    serde_json::to_string(&Checked {
        ok: true,
        protocol: "json_schema_event",
        spec_version: DRAFT,
        title,
        operations: [Operation {
            method: "EVENT",
            path: title,
            operation_id: None,
            summary,
        }],
    })
    .expect("JSON event metadata")
}
