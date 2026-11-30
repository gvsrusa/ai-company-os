//! Build the HTTP representation directly from PostgreSQL's JSON rows. The wire shape uses
//! column order for the outer row and JavaScript property order for nested JSON objects.
use crate::json_string::{quote_units, units};
use indexmap::IndexMap;
use serde_json::value::RawValue;
use std::collections::HashMap;

pub fn query_document(rows: &crate::Rows, cap: u32) -> Result<Vec<u8>, serde_json::Error> {
    let mut body = format!(
        r#"{{"columns":{},"rows":["#,
        serde_json::to_string(&rows.columns)?
    );
    for (i, raw) in rows.rows.iter().enumerate() {
        if i > 0 {
            body.push(',');
        }
        let fields: HashMap<String, &RawValue> = serde_json::from_str(raw)?;
        body.push('[');
        for (j, name) in rows.columns.iter().enumerate() {
            if j > 0 {
                body.push(',');
            }
            if let Some(value) = fields.get(name) {
                append_value(&mut body, value);
            } else {
                body.push_str("null");
            }
        }
        body.push(']');
    }
    use std::fmt::Write;
    write!(body, r#"],"truncated":{},"rowCap":{cap}}}"#, rows.truncated).expect("String write");
    Ok(body.into_bytes())
}

enum Node<'a> {
    Scalar(&'a str),
    String(String),
    Array(Vec<usize>),
    Object(Vec<(String, usize)>),
}
enum Container {
    Array(Vec<usize>),
    Object {
        fields: IndexMap<String, usize>,
        key: Option<String>,
    },
}
impl Container {
    fn push(&mut self, node: usize) {
        match self {
            Self::Array(nodes) => nodes.push(node),
            Self::Object { fields, key } => {
                fields.insert(key.take().expect("validated JSON object key"), node);
            }
        }
    }
    fn finish<'a>(self) -> Node<'a> {
        match self {
            Self::Array(nodes) => Node::Array(nodes),
            Self::Object { fields, .. } => {
                let mut fields: Vec<_> = fields.into_iter().collect();
                // ECMAScript enumerates canonical array-index keys first, then other keys
                // in insertion order. A repeated key replaces only its value.
                fields.sort_by_key(|(key, _)| {
                    let k = &key[1..key.len() - 1];
                    if k.starts_with('+') || (k.len() > 1 && k.starts_with('0')) {
                        u32::MAX
                    } else {
                        k.parse::<u32>().unwrap_or(u32::MAX)
                    }
                });
                Node::Object(fields)
            }
        }
    }
}

fn append_value(out: &mut String, raw: &RawValue) {
    // RawValue has already validated this input. An explicit stack handles deeply nested data
    // without recursive parsing, rendering, or destruction. Every node is owned in one arena.
    let s = raw.get();
    let b = s.as_bytes();
    let mut nodes = vec![];
    let mut containers = Vec::<Container>::new();
    let mut i = 0;
    while i < b.len() {
        let node = match b[i] {
            b'[' => {
                containers.push(Container::Array(vec![]));
                i += 1;
                continue;
            }
            b'{' => {
                containers.push(Container::Object {
                    fields: IndexMap::new(),
                    key: None,
                });
                i += 1;
                continue;
            }
            b'}' | b']' => {
                i += 1;
                containers.pop().expect("validated JSON container").finish()
            }
            b' ' | b'\t' | b'\n' | b'\r' | b',' | b':' => {
                i += 1;
                continue;
            }
            b'"' => {
                let start = i;
                i += 1;
                while b[i] != b'"' {
                    i += if b[i] == b'\\' { 2 } else { 1 };
                }
                i += 1;
                let str = quote_units(&units(&s[start..i]));
                if let Some(Container::Object { key, .. }) = containers.last_mut()
                    && key.is_none()
                {
                    *key = Some(str);
                    continue;
                }
                Node::String(str)
            }
            _ => {
                let start = i;
                while i < b.len()
                    && !matches!(b[i], b',' | b'}' | b']' | b' ' | b'\t' | b'\n' | b'\r')
                {
                    i += 1;
                }
                Node::Scalar(&s[start..i])
            }
        };
        if let Some(parent) = containers.last_mut() {
            parent.push(nodes.len());
        }
        nodes.push(node);
    }
    enum Part<'a> {
        Text(&'a str),
        Node(usize),
    }
    let mut work = vec![Part::Node(nodes.len() - 1)];
    while let Some(part) = work.pop() {
        let id = match part {
            Part::Node(id) => id,
            Part::Text(text) => {
                out.push_str(text);
                continue;
            }
        };
        match &nodes[id] {
            Node::Scalar(s) => out.push_str(s),
            Node::String(s) => out.push_str(s),
            Node::Array(children) => {
                out.push('[');
                work.push(Part::Text("]"));
                for (i, &id) in children.iter().enumerate().rev() {
                    work.push(Part::Node(id));
                    if i > 0 {
                        work.push(Part::Text(","));
                    }
                }
            }
            Node::Object(fields) => {
                out.push('{');
                work.push(Part::Text("}"));
                for (i, (key, id)) in fields.iter().enumerate().rev() {
                    work.push(Part::Node(*id));
                    work.push(Part::Text(":"));
                    work.push(Part::Text(key));
                    if i > 0 {
                        work.push(Part::Text(","));
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn deeply_nested_column_uses_bounded_stack() {
        let value = format!("{}null{}", "[".repeat(2_000), "]".repeat(2_000));
        let result = crate::Rows {
            columns: vec!["v".into()],
            rows: vec![format!(r#"{{"v":{value}}}"#)],
            truncated: false,
        };
        let body = String::from_utf8(query_document(&result, 1000).unwrap()).unwrap();
        assert!(body.contains(&format!(r#""rows":[[{value}]]"#)));
    }

    #[test]
    fn nested_keys_and_string_escapes_match_the_existing_json_response() {
        let rows=crate::Rows{columns:vec!["data".into(),"n".into()],rows:vec![r#"{"n":1,"data":{"a":"\u00e9","6":false,"01":2,"3":7,"a":"\ud800","4294967295":4,"1":["\/", "💐"]}}"#.into()],truncated:false};
        let body = query_document(&rows, 1000).unwrap();
        assert_eq!(
            std::str::from_utf8(&body).unwrap(),
            r#"{"columns":["data","n"],"rows":[[{"1":["/","💐"],"3":7,"6":false,"a":"\ud800","01":2,"4294967295":4},1]],"truncated":false,"rowCap":1000}"#
        );
    }
}
