use napi::{Error, Result};
use napi_derive::napi;
use serde_json::Value;

fn parse(doc: &str) -> Result<Value> {
    serde_json::from_str(doc).map_err(|e| Error::from_reason(format!("Invalid contract JSON: {e}")))
}

#[napi]
pub fn contract_preflight(doc: String, check_dangling: bool) -> Result<Vec<String>> {
    Ok(aicos_catalog::document::preflight(
        &parse(&doc)?,
        check_dangling,
    ))
}
