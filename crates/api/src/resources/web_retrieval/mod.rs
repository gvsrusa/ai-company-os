//! ADR-0227 (Cowork slice 13): the web searches one run made, read from the receipts its
//! `web_search` tool events recorded (no table of its own). Each retrieval is keyed by run and
//! tool sequence and says what was asked (connector, query, bounds), what happened (outcome,
//! destination, status, time, response digest, charge disposition) and the search-result snippets
//! it returned, numbered as the run was told to cite them. The run's answer is returned beside
//! them with the citation numbers it used. Snippet text is withheld once its retention passes.
//! Isolated page inspection is not qualified on any renderer, so it is reported as unavailable.
pub(in crate::resources) mod read;
use super::*;
use axum::{Router, routing::get};

pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/agent-runs/{run_id}/web-retrievals", get(read::list))
        .route(
            "/v1/agent-runs/{run_id}/web-retrievals/{tool_seq}",
            get(read::one),
        )
}
