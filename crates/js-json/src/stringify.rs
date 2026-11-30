//! JSON bytes used by the HTTP protocol and content-addressed records.
use serde_json::Value;

#[derive(Clone, Copy)]
enum KeyOrder {
    ObjectKeys,
    Sorted,
}

/// Object keys with a canonical JS array index enumerate first in numeric order.
pub fn array_index(key: &str) -> u32 {
    if key.starts_with('+') || (key.len() > 1 && key.starts_with('0')) {
        u32::MAX
    } else {
        key.parse().unwrap_or(u32::MAX)
    }
}

fn write(out: &mut String, value: &Value, order: KeyOrder) {
    match value {
        Value::Object(obj) => {
            let mut fields: Vec<_> = obj.iter().collect();
            match order {
                KeyOrder::ObjectKeys => fields.sort_by_key(|(k, _)| array_index(k)),
                KeyOrder::Sorted => {
                    fields.sort_unstable_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()))
                }
            }
            out.push('{');
            for (i, (key, value)) in fields.into_iter().enumerate() {
                if i != 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).expect("JSON string"));
                out.push(':');
                write(out, value, order);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i != 0 {
                    out.push(',');
                }
                write(out, item, order);
            }
            out.push(']');
        }
        Value::Number(n) => {
            let v = n.as_f64().expect("JSON number");
            out.push_str(ryu_js::Buffer::new().format_finite(v));
        }
        other => out.push_str(&other.to_string()),
    }
}

/// Match JSON.stringify for JSON values with ordinary object key enumeration.
pub fn ordinary(value: &Value) -> String {
    let mut out = String::new();
    write(&mut out, value, KeyOrder::ObjectKeys);
    out
}

/// Match the API's recursively key-sorted canonical JSON for hashes and digests.
pub fn canonical(value: &Value) -> String {
    let mut out = String::new();
    write(&mut out, value, KeyOrder::Sorted);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn number_spelling_and_object_key_order_match_javascript() {
        let v:Value=serde_json::from_str(r#"{"z":[1e-7,1e-6,-0.0,1.0,9007199254740993],"42":1,"3":2,"03":true,"\ue000":3,"😀":4}"#).unwrap();
        assert_eq!(
            ordinary(&v),
            r#"{"3":2,"42":1,"z":[1e-7,0.000001,0,1,9007199254740992],"03":true,"":3,"😀":4}"#
        );
        assert_eq!(
            canonical(&v),
            r#"{"03":true,"3":2,"42":1,"z":[1e-7,0.000001,0,1,9007199254740992],"😀":4,"":3}"#
        );
    }
}
