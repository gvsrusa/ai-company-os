//! ADR-0220 (Cowork slice 11): the CLI agents an enrolled private worker installation detected
//! on its host. The installation reports a bounded result of a fixed catalog of metadata-only
//! probes with its own live credential (`report`); owners and admins read it with the states the
//! server derives from the current pool and installation (`read`). Detection is not
//! certification and never makes a backend eligible to launch (ADR-0045).
mod read;
mod report;
use super::*;
use axum::{
    Router,
    routing::{get, post},
};

/// The fixed probe catalog (`CLI_PROBE_IDS` in `packages/contracts/src/cli-inventory.ts`), in
/// display order, with product names.
pub(crate) const CATALOG: [(&str, &str); 5] = [
    ("claude_code", "Claude Code"),
    ("codex", "Codex"),
    ("gemini_cli", "Gemini CLI"),
    ("hermes", "Hermes"),
    ("openclaw", "OpenClaw"),
];

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/worker-pools/installations/{installation_id}/cli-inventory",
            post(report::report),
        )
        .route(
            "/v1/worker-pools/{pool_id}/installations/{installation_id}/cli-inventory",
            get(read::read),
        )
}
