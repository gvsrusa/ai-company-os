//! Routines: work a person authorizes in advance to start at a scheduled time.
//!
//! - `oneshot` (Cowork 19a, ADR-0231): one approved local-time occurrence.
//! - `recurrence` (Cowork 19b, ADR-0231 addendum): an approved cron or interval schedule, its
//!   revisions, pause/resume, missed-trigger reconciliation and agent-proposed drafts.
//! - `presets` (Cowork 19c, ADR-0231 addendum 2): routines of a conversation from presets or
//!   selected history, Run now and the occurrence ledger.
pub(crate) mod oneshot;
mod presets;
pub(crate) mod recurrence;

pub fn router() -> axum::Router<crate::App> {
    oneshot::router()
        .merge(recurrence::router())
        .merge(presets::router())
}
