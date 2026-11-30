//! JavaScript string handling for JSON protocols that can carry unpaired UTF-16 surrogates.
#[cfg(feature = "collation")]
pub mod collation;
pub mod stringify;
use serde::de::{Deserialize, Deserializer, Visitor};
use serde_json::value::RawValue;
use std::fmt;

// Only ASCII protocol keys are inspected. Unknown keys can contain unmatched UTF-16
// surrogates; accepting their raw JSON bytes keeps the rest of the envelope readable.
#[derive(Eq, Hash, PartialEq)]
pub struct Key(pub String);
impl<'de> Deserialize<'de> for Key {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Bytes;
        impl Visitor<'_> for Bytes {
            type Value = Key;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("JSON field name")
            }
            fn visit_bytes<E>(self, bytes: &[u8]) -> Result<Key, E> {
                Ok(Key(String::from_utf8_lossy(bytes).into_owned()))
            }
        }
        deserializer.deserialize_bytes(Bytes)
    }
}
impl std::borrow::Borrow<str> for Key {
    fn borrow(&self) -> &str {
        &self.0
    }
}

pub fn units(raw: &str) -> Vec<u16> {
    let mut chars = raw[1..raw.len() - 1].chars();
    let mut output = Vec::new();
    while let Some(c) = chars.next() {
        if c != '\\' {
            output.extend_from_slice(c.encode_utf16(&mut [0; 2]));
            continue;
        }
        let next = chars.next().expect("validated JSON escape");
        let unit = match next {
            'u' => (0..4).fold(0u16, |n, _| {
                n * 16
                    + chars
                        .next()
                        .and_then(|h| h.to_digit(16))
                        .expect("validated Unicode escape") as u16
            }),
            'b' => 8,
            'f' => 12,
            't' => 9,
            'r' => 13,
            'n' => 10,
            _ => next as u16,
        };
        output.push(unit);
    }
    output
}

pub fn quote_units(value: &[u16]) -> String {
    use std::fmt::Write;
    let mut out = String::from("\"");
    for c in char::decode_utf16(value.iter().copied()) {
        match c {
            Ok('"') => out.push_str("\\\""),
            Ok('\\') => out.push_str("\\\\"),
            Ok('\n') => out.push_str("\\n"),
            Ok('\r') => out.push_str("\\r"),
            Ok('\t') => out.push_str("\\t"),
            Ok('\u{8}') => out.push_str("\\b"),
            Ok('\u{c}') => out.push_str("\\f"),
            Ok(c) if c < ' ' => write!(out, "\\u{:04x}", c as u32).expect("String write"),
            Ok(c) => out.push(c),
            Err(e) => write!(out, "\\u{:04x}", e.unpaired_surrogate()).expect("String write"),
        }
    }
    out.push('"');
    out
}

pub fn short(raw: Option<&&RawValue>, limit: usize, default: &str) -> Vec<u16> {
    let mut value = raw
        .filter(|v| v.get().starts_with('"'))
        .map(|v| units(v.get()))
        .unwrap_or_else(|| default.encode_utf16().collect());
    value.truncate(limit);
    value
}

pub fn is_space(u: u16) -> bool {
    char::from_u32(u32::from(u))
        .is_some_and(|c| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// Convert a JavaScript string containing a JSON document into input for a UTF-8 parser.
pub fn json_text(body: &[u16]) -> String {
    String::from_utf16(body).unwrap_or_else(|_| {
        // A JavaScript caller may supply literal unpaired surrogates inside a JSON string.
        // Escape them without turning an existing invalid escape into a valid string.
        use std::fmt::Write;
        let mut text = String::new();
        let mut escaped = false;
        for unit in char::decode_utf16(body.iter().copied()) {
            match unit {
                Ok(c) => {
                    text.push(c);
                    escaped = c == '\\' && !escaped;
                }
                Err(_) if escaped => {
                    text.push('\u{fffd}');
                    escaped = false;
                }
                Err(e) => write!(text, "\\u{:04x}", e.unpaired_surrogate()).expect("String write"),
            }
        }
        text
    })
}
