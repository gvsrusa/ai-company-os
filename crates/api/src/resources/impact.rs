//! Contract publication, proposals, simulations and pull-request impact.
mod analysis;
mod propose;
mod publish;
mod pull;
mod simulation;
mod validate;

use super::*;
use aicos_catalog::impact::Budget;
use analysis::{Analysis, analyse, digest_evidence, uncompared_versions};
use axum::{Router, extract::Request, routing::post};
use simulation::simulation;
use validate::{candidate_fields, require_valid, validate_contract};

const COVERAGE_NOTE: &str = "Only registered consumers are known. Applications that call this interface without a registered dependency are not covered by this assessment.";

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/interfaces/{interface_id}/versions",
            post(publish::handler),
        )
        .route(
            "/v1/interfaces/{interface_id}/change-proposals",
            post(propose::handler),
        )
        .route(
            "/v1/interfaces/{interface_id}/change-simulations",
            post(simulation::handler),
        )
        .route(
            "/v1/pull-requests/{pull_request_id}/impact-checks",
            post(pull::handler),
        )
}
