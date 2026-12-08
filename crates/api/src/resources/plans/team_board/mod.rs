//! Cowork 16 (docs/design/cowork/BATCH2.md §16): an applied plan of an objective read as a team
//! board. A read composed from existing records (plans, launches, runs, reviews, approvals,
//! acceptances and evidence); nothing is stored for it, and every action it offers is taken by the
//! existing version-checked launch, review and transition handlers.
mod read;
use super::*;
pub(super) use read::board;
