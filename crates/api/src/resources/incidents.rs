mod attestations;
mod dependabot;
mod intake;
mod ownership;
mod records;
mod remediation;
mod settings;
mod signal_lifecycle;
mod sources;
use super::{
    TenantScope, Tx, active_member, change::Change, ensure_company, input, scope, uuid_param, write,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    idempotency::PostKey,
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, put},
};
use serde_json::{Value, json};

const STALE: Problem =
    Problem::PreconditionFailed("If-Match does not match the current version.", None);
pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/signals",
            get(records::list).post(intake::report),
        )
        .route(
            "/webhooks/signals/{source_id}",
            axum::routing::post(intake::webhook),
        )
        .route(
            "/v1/repositories/{repository_id}/sync-security-alerts",
            axum::routing::post(dependabot::sync),
        )
        .merge(remediation::transitions())
        .route(
            "/v1/signals/{signal_id}",
            get(records::signal).patch(signal_lifecycle::triage),
        )
        .route(
            "/v1/signals/{signal_id}/close",
            axum::routing::post(signal_lifecycle::close),
        )
        .route(
            "/v1/tasks/{task_id}/change-records",
            get(records::task).post(remediation::create),
        )
        .route(
            "/v1/change-records/{change_record_id}",
            get(records::change),
        )
        .route(
            "/v1/companies/{company_id}/signal-sources",
            get(sources::list).post(sources::create),
        )
        .route(
            "/v1/signal-sources/{source_id}/disable",
            axum::routing::post(sources::disable),
        )
        .route(
            "/v1/companies/{company_id}/operations-settings",
            get(settings::read).put(settings::write),
        )
        .route(
            "/v1/companies/{company_id}/service-ownership",
            get(ownership::list),
        )
        .route(
            "/v1/applications/{application_id}/on-call",
            put(ownership::assign),
        )
        .route(
            "/v1/companies/{company_id}/policy-attestations",
            get(attestations::list).post(attestations::record),
        )
}

fn parse(s: &str) -> Result<Value, Problem> {
    serde_json::from_str(s).map_err(|_| Problem::Internal)
}

async fn audit(
    ctx: &mut TenantScope,
    id: &RequestId,
    kind: &'static str,
    key: &str,
    version: i32,
    names: (&str, &str),
    metadata: Value,
) -> Result<(), Problem> {
    let mut payload = metadata.clone();
    payload["id"] = json!(key);
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key,
        kind,
        version,
    }
    .record_as(
        &mut ctx.tx,
        if ctx.role == "service" {
            "service"
        } else {
            "human"
        },
        names.0,
        names.1,
        metadata,
        payload,
    )
    .await
}
