use napi::{Error, Result};
use napi_derive::napi;

fn parse<T: serde::de::DeserializeOwned>(doc: &str) -> Result<T> {
    serde_json::from_str(doc).map_err(|e| Error::from_reason(format!("Invalid contract JSON: {e}")))
}

#[napi]
pub fn contract_preflight(doc: String, check_dangling: bool) -> Result<Vec<String>> {
    Ok(aicos_catalog::document::preflight(
        &parse(&doc)?,
        check_dangling,
    ))
}

#[napi]
pub fn check_event_schema(doc: String) -> Result<String> {
    Ok(aicos_catalog::event_schema::validate(&parse(&doc)?))
}

#[napi]
pub fn schema_structure_issues(doc: String) -> Result<String> {
    serde_json::to_string(&aicos_catalog::event_schema::structure(&parse(&doc)?))
        .map_err(|e| Error::from_reason(e.to_string()))
}

#[napi]
pub fn diff_open_api(baseline: String, candidate: String) -> Result<String> {
    let report = aicos_catalog::diff::openapi::diff(&parse(&baseline)?, &parse(&candidate)?);
    serde_json::to_string(&report).map_err(|e| Error::from_reason(e.to_string()))
}

#[napi]
pub fn catalog_event_operations(doc: String) -> Result<String> {
    serde_json::to_string(&aicos_catalog::events::operations(&parse(&doc)?))
        .map_err(|e| Error::from_reason(e.to_string()))
}

#[napi]
pub fn diff_catalog_events(baseline: String, candidate: String, asyncapi: bool) -> Result<String> {
    let report =
        aicos_catalog::diff::events::diff(&parse(&baseline)?, &parse(&candidate)?, asyncapi);
    serde_json::to_string(&report).map_err(|e| Error::from_reason(e.to_string()))
}

#[napi]
pub fn check_async_api(doc: String) -> Result<String> {
    Ok(aicos_catalog::asyncapi::validate(&parse(&doc)?).to_string())
}

#[napi]
pub fn check_open_api(doc: String) -> Result<Option<String>> {
    Ok(aicos_catalog::openapi::check(&parse(&doc)?).map(|check| check.to_string()))
}

#[napi]
pub const MAX_PINNED_COMPARISONS: u32 = aicos_catalog::impact::MAX_PINNED_COMPARISONS;

#[napi]
pub fn order_catalog_versions(
    latest: Option<String>,
    rows: String,
    pins: String,
) -> Result<String> {
    let ordered = aicos_catalog::impact::order(latest.as_deref(), parse(&rows)?, parse(&pins)?);
    serde_json::to_string(&ordered).map_err(|e| Error::from_reason(e.to_string()))
}
#[napi]
pub fn select_catalog_comparisons(
    versions: String,
    candidate_bytes: u32,
    budget: String,
) -> Result<String> {
    let selection = aicos_catalog::impact::select(
        parse(&versions)?,
        u64::from(candidate_bytes),
        parse(&budget)?,
    );
    serde_json::to_string(&selection).map_err(|e| Error::from_reason(e.to_string()))
}
#[napi]
pub fn catalog_impact_evidence(value: String) -> Result<String> {
    Ok(aicos_catalog::impact::evidence_digest(parse(&value)?))
}
