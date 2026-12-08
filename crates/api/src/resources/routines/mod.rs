//! Routines: work a person authorizes in advance to start at a scheduled time.
//!
//! - `oneshot` (Cowork 19a, ADR-0231): one approved local-time occurrence.
pub(crate) mod oneshot;

pub fn router() -> axum::Router<crate::App> {
    oneshot::router()
}
