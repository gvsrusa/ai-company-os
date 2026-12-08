//! Company skills (ADR-0223). `versions`: Cowork 06 — install, activate and revoke one versioned
//! skill. Later slices add package intake (06b) and chat drafting (06c) beside it.
pub mod chat_drafts;
pub mod intake;
pub mod registry;
pub mod versions;

pub fn router() -> axum::Router<crate::App> {
    versions::router()
        .merge(intake::router())
        .merge(registry::router())
        .merge(chat_drafts::router())
}
