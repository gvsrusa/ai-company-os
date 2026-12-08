//! Cowork 06b (ADR-0223 addendum): import skill packages and revoke the reviewed set of revisions.
//!
//! Intake accepts a folder, a parent folder of several packages, a ZIP or one SKILL.md under one
//! set of ceilings, and returns one attributable result per candidate. Accepted candidates are
//! normalized into `aicos.skill/v1` and verified like a pasted package; installing one needs its
//! explicit selection with the exact digest reviewed, and then follows the 0204 flow (a member's
//! private draft, an owner/admin's pinned revision). Staged bytes of unselected candidates are
//! disposed of within 24 h (migration 0209). Batch revocation revokes exactly the reviewed set
//! of installed revisions, or nothing when what it affects changed since the preview.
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
pub(crate) mod archive;
pub(in crate::resources::skills) mod create;
pub(crate) mod normalize;
mod plan;
mod revoke;
mod select;
mod used_by;

#[allow(unused_imports)] // the integrator's entry point for plan drafts (06 follow-up)
pub(crate) use plan::record_plan;

use super::super::{Tx, input, scope, uuid_param, valid_dto_uuid};
use super::versions::{self, manifest};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::issue,
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Map, Value, json};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/skill-intakes",
            post(create::create),
        )
        .route(
            "/v1/companies/{company_id}/skill-intakes/{intake_id}",
            get(create::read),
        )
        .route(
            "/v1/companies/{company_id}/skill-intakes/{intake_id}/items/{item_id}",
            get(create::item),
        )
        .route(
            "/v1/companies/{company_id}/skill-intakes/{intake_id}/installations",
            post(select::install),
        )
        .route(
            "/v1/companies/{company_id}/skills/{key}/used-by",
            get(used_by::used_by),
        )
        .route(
            "/v1/companies/{company_id}/skill-versions/{version_id}/files",
            get(used_by::file),
        )
        .route(
            "/v1/companies/{company_id}/skill-revocation-previews",
            post(revoke::preview),
        )
        .route(
            "/v1/companies/{company_id}/skill-revocation-batches",
            post(revoke::confirm),
        )
        .route("/v1/plan-drafts/{draft_id}/skills", get(plan::receipts))
}

/// A strict array of distinct UUIDs at `field` (1..=`max`).
pub(super) fn uuids(
    obj: &Map<String, Value>,
    field: &str,
    max: usize,
    errors: &mut Vec<Value>,
) -> Vec<String> {
    let Some(items) = obj.get(field).and_then(Value::as_array) else {
        errors.push(issue(
            field,
            &format!(
                "Invalid input: expected array, received {}",
                crate::tenants::type_name(obj.get(field))
            ),
        ));
        return vec![];
    };
    if items.is_empty() || items.len() > max {
        errors.push(issue(field, &format!("must list 1 to {max} items")));
    }
    let mut out: Vec<String> = vec![];
    for (i, v) in items.iter().enumerate() {
        match v.as_str() {
            Some(s) if valid_dto_uuid(s) => {
                let s = s.to_ascii_lowercase();
                if out.contains(&s) {
                    errors.push(issue(&format!("{field}.{i}"), "listed twice"));
                } else {
                    out.push(s);
                }
            }
            _ => errors.push(issue(&format!("{field}.{i}"), "Invalid UUID")),
        }
    }
    out
}

/// The import form (`{manifest, files:[{path,content}]}`) of a stored package.
pub(super) fn import_form(stored: &Value) -> Value {
    json!({
        "manifest": stored["manifest"],
        "files": stored["files"].as_array().into_iter().flatten()
            .map(|f| json!({"path": f["path"], "content": f["content"]}))
            .collect::<Vec<_>>(),
    })
}

/// The canonical digest of an impact or other structured value.
pub(super) fn value_digest(v: &Value) -> String {
    manifest::package_digest(v)
}
