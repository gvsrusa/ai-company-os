//! Self-contained interface contract validation.
pub mod asyncapi;
pub mod diff;
pub mod document;
pub mod event_schema;
pub mod events;
pub mod impact;
pub mod openapi;

pub fn digest(doc: &serde_json::Value) -> String {
    let canonical = aicos_js_json::stringify::canonical(doc);
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(
            &ring::digest::SHA256,
            canonical.as_bytes()
        ))
    )
}
