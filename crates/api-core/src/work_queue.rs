//! Select a page from the caller's eligible queue items. Source order decides which item
//! owns a shared record. Filtering and cursor comparisons happen after that decision.
use std::collections::HashSet;

/// Earlier kinds in the same slot must be read even for a single-kind lookup.
pub fn source_kinds(kind: &str) -> Vec<&str> {
    const TASK: &[&str] = &[
        "task_review",
        "failed_run",
        "blocked_task",
        "failed_handoff",
        "rework_requested",
    ];
    const PLAN: &[&str] = &["plan_ready", "plan_failed"];
    for slot in [TASK, PLAN] {
        if let Some(index) = slot.iter().position(|k| *k == kind) {
            return slot[..=index].to_vec();
        }
    }
    vec![kind]
}

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
pub struct Position<'a> {
    pub waiting_since: &'a str,
    pub id: &'a str,
    pub kind: &'a str,
}

pub struct Candidate<'a> {
    pub position: Position<'a>,
    pub record_type: &'a str,
}

fn slot(kind: &str) -> &str {
    match kind {
        "staging_invalidated"
        | "reviewer_unavailable"
        | "capability_question"
        | "capability_question_stranded"
        | "authorization_expired" => kind,
        _ => "",
    }
}

/// Returns indices into the input, including one extra when a continuation is available.
/// Waiting times, UUIDs and kind names on the wire are all ASCII.
pub fn page(
    candidates: &[Candidate<'_>],
    kind: Option<&str>,
    after: Option<Position<'_>>,
    limit: usize,
) -> Vec<usize> {
    let mut seen = HashSet::new();
    let mut selected = Vec::new();
    for (index, candidate) in candidates.iter().enumerate() {
        let key = candidate.position;
        if seen.insert((slot(key.kind), candidate.record_type, key.id))
            && kind.is_none_or(|k| key.kind == k)
            && after.is_none_or(|p| key > p)
        {
            selected.push(index);
        }
    }
    selected.sort_by_key(|i| candidates[*i].position);
    selected.truncate(limit.saturating_add(1));
    selected
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn skips_hidden_items_before_filtering_or_continuing() {
        let candidate = |kind, time| Candidate {
            position: Position {
                waiting_since: time,
                id: "id",
                kind,
            },
            record_type: "task",
        };
        let rows = [
            candidate("task_review", "1"),
            candidate("failed_run", "2"),
            candidate("reviewer_unavailable", "1"),
        ];
        assert!(page(&rows, Some("failed_run"), None, 4).is_empty());
        assert_eq!(page(&rows, None, None, 1), [2, 0]);
        assert_eq!(page(&rows, None, Some(rows[2].position), 1), [0]);
        assert!(page(&rows, None, Some(rows[0].position), 1).is_empty());
    }
}
