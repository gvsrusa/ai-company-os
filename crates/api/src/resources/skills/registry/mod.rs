//! Cowork 25 (ADR-0234): import a digest-pinned public skill through local review.
//!
//! Company-scoped search and version listing of an operator-approved, read-only public registry,
//! and `POST CO/skill-registry/intakes`, which downloads exactly one listed version, verifies the
//! bytes against the digest the registry lists for it and stages them as a 06b intake (migration
//! 0209) with immutable registry provenance (migration 0220). Review, selection of the local
//! package digest, approval, installation and revocation are 06b/06's, unchanged; a registry
//! publisher name or reputation score is a claim with its source and confers no local approval.
//! Only explicit search terms and the selected package/version locator ever leave the deployment,
//! always as a GET; the registry is never written to.
/// ISO-8601 UTC text of a timestamp column, as a static SQL fragment.
macro_rules! iso {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}
pub(crate) mod adapter;
mod intake;
mod search;

pub(crate) use intake::fresh;

use super::super::{Tx, input, scope, uuid_param};
use super::versions;
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::issue,
};
use axum::{
    Router,
    extract::{Extension, Path, RawQuery, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/skill-registry/search",
            get(search::search),
        )
        .route(
            "/v1/companies/{company_id}/skill-registry/versions",
            get(search::versions),
        )
        .route(
            "/v1/companies/{company_id}/skill-registry/intakes",
            post(intake::create),
        )
        .route(
            "/v1/companies/{company_id}/skill-registry/intakes/{intake_id}",
            get(intake::read),
        )
}

/// The registry as the caller may see it: identity, approved origin and qualification.
fn identity(r: &adapter::Registry) -> Value {
    json!({"id": r.id, "origin": r.origin(), "qualification": "standIn"})
}

/// The current instant as `YYYY-MM-DDTHH:MM:SS.mmmZ`.
fn now() -> String {
    chrono::Utc::now()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}
