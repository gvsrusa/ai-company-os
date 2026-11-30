//! Render accepted-work evidence into the knowledge store's UTF-8 byte budget.
mod render;
use serde::Deserialize;
use std::collections::{BTreeMap, HashSet};

pub const BODY_LIMIT: usize = 51_200;
const MAX_EVIDENCE: usize = 50;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    title: String,
    accepted_at: String,
    reason: String,
    decision_link: String,
    receipt: Option<Receipt>,
    description: Option<String>,
    criteria: Vec<String>,
    criteria_version: i32,
    assessed: Option<BTreeMap<usize, Assessment>>,
    evidence: Vec<Evidence>,
    cited: HashSet<String>,
    rebuilt: Option<Rebuilt>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    transition_id: String,
    task_version: i32,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rebuilt {
    failure_id: String,
    rebuilt_at: String,
    omitted: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Assessment {
    assessment: String,
    evidence_ids: Vec<String>,
}
#[derive(Deserialize)]
struct Evidence {
    id: String,
    evidence_type: String,
    origin: String,
    artifact_uri: Option<String>,
    content_sha256: Option<String>,
    observed_at: String,
}
#[derive(Clone, Copy, PartialEq)]
enum Detail {
    Full,
    Brief,
    Reference,
}
#[derive(Clone, Copy)]
struct Limits {
    title: usize,
    reason: usize,
    description: usize,
    criterion: usize,
    uri: usize,
}
const ALL: usize = usize::MAX;
const SIZES: [Limits; 5] = [
    Limits {
        title: ALL,
        reason: ALL,
        description: ALL,
        criterion: ALL,
        uri: ALL,
    },
    Limits {
        title: ALL,
        reason: 1000,
        description: 2000,
        criterion: 500,
        uri: 300,
    },
    Limits {
        title: 200,
        reason: 500,
        description: 500,
        criterion: 200,
        uri: 120,
    },
    Limits {
        title: 120,
        reason: 300,
        description: 200,
        criterion: 100,
        uri: 80,
    },
    Limits {
        title: 80,
        reason: 120,
        description: 80,
        criterion: 40,
        uri: 40,
    },
];

pub fn body(input: &Input, max_bytes: usize) -> String {
    let index = render::Index::new(input);
    let render = |limits, uncited, detail| index.render(input, limits, uncited, detail, max_bytes);
    for limits in SIZES {
        let body = render(limits, input.evidence.len(), Detail::Full);
        if body.len() <= max_bytes {
            return body;
        }
    }
    let shortest = SIZES[SIZES.len() - 1];
    if render(shortest, 0, Detail::Full).len() <= max_bytes {
        let (mut low, mut high) = (0, input.evidence.len().min(MAX_EVIDENCE));
        while low < high {
            let mid = (low + high).div_ceil(2);
            if render(shortest, mid, Detail::Full).len() <= max_bytes {
                low = mid;
            } else {
                high = mid - 1;
            }
        }
        return render(shortest, low, Detail::Full);
    }
    let brief = render(shortest, 0, Detail::Brief);
    if brief.len() <= max_bytes {
        return brief;
    }
    render(shortest, 0, Detail::Reference)
}
