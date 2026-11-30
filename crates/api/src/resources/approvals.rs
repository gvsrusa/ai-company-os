pub(super) mod center;
mod create;
mod decision;
mod execute;
pub(super) use create::create;
pub(super) use execute::{Effect, execute};
pub(super) use requests::load;
mod policies;
mod raise;
mod requests;
mod revoke;
mod title;
use super::{Tx, change::Change, ensure_company, input, scope, uuid_param, write};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use serde_json::{Value, json};
pub(super) use title::title;

pub(super) const ACTIONS: &[&str] = &[
    "pull_request.merge",
    "http.write",
    "mcp.call",
    "data.export",
    "deployment.promote",
    "architecture.reuse",
    "contract.retire_exception",
    "change.implement",
];

pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/tenants/{tenant_id}/approvals", get(center::get))
        .route(
            "/v1/companies/{company_id}/approval-requests",
            get(requests::list).post(raise::handle),
        )
        .route(
            "/v1/approval-requests/{request_id}/decisions",
            post(decision::handle),
        )
        .route(
            "/v1/approval-requests/{request_id}/execute",
            post(execute::handle),
        )
        .route("/v1/approval-requests/{request_id}", get(requests::get))
        .route(
            "/v1/approval-requests/{request_id}/revoke",
            post(revoke::revoke),
        )
        .route(
            "/v1/companies/{company_id}/approval-policies",
            get(policies::list),
        )
        .route(
            "/v1/companies/{company_id}/approval-policies/{action}",
            put(policies::put),
        )
}
