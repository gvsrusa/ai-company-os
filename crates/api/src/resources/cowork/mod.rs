//! Cowork (docs/design/cowork/DECISIONS.md §4): company-level reads composed from existing
//! records. Nothing here stores state of its own.
pub mod roster;
mod work;
use super::*;
use axum::{Router, routing::get};

pub fn router() -> Router<App> {
    Router::new().route("/v1/companies/{company_id}/cowork/work", get(work::list))
}
