use aicos_api_core::work_queue::{self, Candidate, Position};
use napi_derive::napi;

#[napi(object)]
pub struct QueuePosition {
    pub ts: String,
    pub id: String,
    pub k: String,
}
impl QueuePosition {
    fn position(&self) -> Position<'_> {
        Position {
            waiting_since: &self.ts,
            id: &self.id,
            kind: &self.k,
        }
    }
}

#[napi(object)]
pub struct QueueCandidate {
    pub ts: String,
    pub id: String,
    pub k: String,
    pub record_type: String,
}

#[napi]
pub fn work_queue_source_kinds(kind: String) -> Vec<String> {
    work_queue::source_kinds(&kind)
        .into_iter()
        .map(str::to_owned)
        .collect()
}

#[napi]
pub fn work_queue_page(
    rows: Vec<QueueCandidate>,
    kind: Option<String>,
    after: Option<QueuePosition>,
    limit: u32,
) -> Vec<u32> {
    let candidates = rows
        .iter()
        .map(|r| Candidate {
            position: Position {
                waiting_since: &r.ts,
                id: &r.id,
                kind: &r.k,
            },
            record_type: &r.record_type,
        })
        .collect::<Vec<_>>();
    work_queue::page(
        &candidates,
        kind.as_deref(),
        after.as_ref().map(QueuePosition::position),
        limit as usize,
    )
    .into_iter()
    .map(|i| i as u32)
    .collect()
}
