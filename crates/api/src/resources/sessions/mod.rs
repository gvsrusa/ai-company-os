//! Cowork sessions (docs/design/cowork/BATCH3.md §14, ADR-0228). `records` holds the
//! project-scoped, person-owned session records: ordered history, record references and draft.
mod draft_queue;
mod command_decisions;
mod history;
pub(in crate::resources) mod lineage;
pub(crate) mod media;
pub(crate) mod mcp_selection;
pub(in crate::resources) mod records;
pub(crate) mod turns;
mod usage;

pub fn router() -> axum::Router<crate::App> {
    records::router()
        .merge(history::router())
        .merge(turns::router())
        .merge(mcp_selection::router())
        .merge(usage::router())
        .merge(draft_queue::router())
        .merge(command_decisions::router())
        .merge(lineage::router())
        .merge(media::router())
}
