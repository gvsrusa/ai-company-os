//! ADR-0240 (Cowork 05c): contextual assistant proposals and roleplay card imports.
//!
//! A proposal is a reviewed draft change to one destination editor's record, made against that
//! record's exact revision and the dependencies that were reviewed with it. It is never applied
//! here: the editor's ordinary writer applies it when the request names the proposal and its
//! digest (`Assistant-Proposal`, `Assistant-Proposal-Digest`), re-resolves the target and records
//! the disposition in its own transaction (`applied_settings`, `applied_defaults`). Registered
//! editors: the company-shared assistant settings and the caller's own picker defaults.
//!
//! A roleplay card preview decodes a PNG or JSON character card into bounded, displayed fields
//! and the exact content an import writes. The ordinary agent-create writer records the import
//! when the request names the preview and its content digest (`record_card_import`).
mod cards;
mod review;
mod targets;

pub(crate) use cards::record_card_import;
pub(crate) use targets::{applied_defaults, applied_settings};

use super::{Tx, ensure_company, input, scope, uuid_param};
use crate::{
    App,
    http::{Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::Response,
    routing::{get, post},
};
use serde_json::{Map, Value, json};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/assistant-proposals",
            post(review::create),
        )
        .route(
            "/v1/companies/{company_id}/assistant-proposals/{proposal_id}",
            get(review::show),
        )
        .route(
            "/v1/companies/{company_id}/assistant-proposals/{proposal_id}/reject",
            post(review::reject),
        )
        .route(
            "/v1/companies/{company_id}/assistant-proposals/{proposal_id}/refresh",
            post(review::refresh),
        )
        .route(
            "/v1/companies/{company_id}/roleplay-card-previews",
            post(cards::preview),
        )
}

/// How long a proposal or a card preview stays reviewable.
pub(super) const REVIEW_HOURS: i64 = 24;

/// `sha256:` + hex over the canonical JSON of `v` (key order independent).
pub(super) fn digest(v: &Value) -> String {
    let canonical = aicos_js_json::stringify::canonical(v);
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, canonical.as_bytes()).as_ref())
    )
}

/// `sha256:` + hex over raw bytes.
pub(super) fn byte_digest(bytes: &[u8]) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, bytes).as_ref())
    )
}

pub(super) fn valid_digest(s: &str) -> bool {
    s.len() == 71
        && s.starts_with("sha256:")
        && s[7..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// A pair of request headers naming a reviewed record and its digest. Neither: `None`. One
/// without the other, or a malformed value: a validation problem.
pub(super) fn reviewed_ref(
    headers: &HeaderMap,
    id_header: &'static str,
    digest_header: &'static str,
) -> Result<Option<(String, String)>, Problem> {
    let get = |h: &str| headers.get(h).map(|v| v.to_str().unwrap_or("").to_owned());
    match (get(id_header), get(digest_header)) {
        (None, None) => Ok(None),
        (Some(id), Some(d)) => {
            let mut errors = Vec::new();
            let id = crate::http::parsed_uuid(&id).map(|u| u.to_string());
            if id.is_none() {
                errors.push(issue(id_header, "Invalid UUID"));
            }
            if !valid_digest(&d) {
                errors.push(issue(digest_header, "expected sha256:<64 hex>"));
            }
            match id {
                Some(id) if errors.is_empty() => Ok(Some((id, d))),
                _ => Err(input::invalid(errors)),
            }
        }
        (Some(_), None) => Err(input::invalid(vec![issue(
            digest_header,
            "required with the reviewed record it names",
        )])),
        (None, Some(_)) => Err(input::invalid(vec![issue(
            id_header,
            "required with the digest it names",
        )])),
    }
}

/// 412: the reviewed thing no longer describes what would be written.
pub(super) fn stale(detail: impl Into<String>) -> Problem {
    Problem::Refused(
        StatusCode::PRECONDITION_FAILED,
        "precondition_failed",
        detail.into(),
    )
}

pub(super) fn parse(raw: &str) -> Result<Value, Problem> {
    serde_json::from_str(raw).map_err(|_| Problem::Internal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn digests_ignore_key_order_and_are_well_formed() {
        let a = digest(&json!({"a":1,"b":[1,2]}));
        assert_eq!(a, digest(&json!({"b":[1,2],"a":1})));
        assert_ne!(a, digest(&json!({"a":1,"b":[2,1]})));
        assert!(valid_digest(&a));
        assert!(!valid_digest("sha256:XYZ"));
        assert!(valid_digest(&byte_digest(b"x")));
    }

    #[test]
    fn a_reviewed_reference_needs_both_headers() {
        let mut h = HeaderMap::new();
        assert!(reviewed_ref(&h, "a", "b").ok().unwrap().is_none());
        h.insert("a", "00000000-0000-4000-8000-000000000001".parse().unwrap());
        assert!(reviewed_ref(&h, "a", "b").is_err());
        h.insert("b", digest(&json!(1)).parse().unwrap());
        assert!(reviewed_ref(&h, "a", "b").ok().unwrap().is_some());
        h.insert("b", "sha256:nope".parse().unwrap());
        assert!(reviewed_ref(&h, "a", "b").is_err());
        h.remove("a");
        assert!(reviewed_ref(&h, "a", "b").is_err());
    }
}
