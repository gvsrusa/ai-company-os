//! Consumer pins and publication evidence shared by simulation, pull request checks and the release gate.
use aicos_js_json::stringify::ordinary;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;

pub const MAX_PINNED_COMPARISONS: u32 = 4;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishedVersion {
    pub id: String,
    pub semantic_version: String,
    pub digest: String,
    pub bytes: u64,
    pub published_ms: i64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumerPin {
    pub version_id: String,
    pub consumer_application_id: String,
    pub consumer_name: String,
    pub environment: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Consumer {
    consumer_application_id: String,
    consumer_name: String,
    environment: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub id: String,
    pub semantic_version: String,
    pub digest: String,
    pub bytes: u64,
    pub latest: bool,
    pub consumers: Vec<Consumer>,
}
fn priority(environment: &str) -> u8 {
    match environment {
        "production" => 0,
        "staging" => 1,
        "development" => 2,
        _ => 3,
    }
}

pub fn order(
    latest: Option<&str>,
    rows: Vec<PublishedVersion>,
    pins: Vec<ConsumerPin>,
) -> Vec<Version> {
    let mut consumers: HashMap<String, Vec<Consumer>> = HashMap::new();
    for pin in pins {
        consumers.entry(pin.version_id).or_default().push(Consumer {
            consumer_application_id: pin.consumer_application_id,
            consumer_name: pin.consumer_name,
            environment: pin.environment,
        });
    }
    let mut ordered: Vec<_> = rows
        .into_iter()
        .map(|row| {
            let pins = consumers.remove(&row.id).unwrap_or_default();
            let rank = pins
                .iter()
                .map(|p| priority(&p.environment))
                .min()
                .unwrap_or(3);
            let version = Version {
                latest: latest == Some(row.id.as_str()),
                id: row.id,
                semantic_version: row.semantic_version,
                digest: row.digest,
                bytes: row.bytes,
                consumers: pins,
            };
            (version, rank, row.published_ms)
        })
        .collect();
    ordered.sort_by(|(a, ar, at), (b, br, bt)| {
        b.latest
            .cmp(&a.latest)
            .then(ar.cmp(br))
            .then(bt.cmp(at))
            .then(a.id.cmp(&b.id))
    });
    ordered.into_iter().map(|(v, _, _)| v).collect()
}

#[derive(Deserialize)]
pub struct CandidateBase {
    pub id: String,
    pub latest: bool,
    pub bytes: u64,
}
#[derive(Clone, Copy, Serialize, Deserialize)]
pub struct Budget {
    pub comparisons: u32,
    pub bytes: u64,
}
impl Default for Budget {
    fn default() -> Self {
        Self {
            comparisons: 40,
            bytes: 24 * 1024 * 1024,
        }
    }
}

#[derive(Serialize)]
pub struct Charge {
    pub id: String,
    pub budget: Budget,
}

/// The latest diff is already available. Charge each additional hydrated contract and the
/// candidate's serialized size to the shared pull-request budget.
pub fn select(
    versions: Vec<CandidateBase>,
    candidate_bytes: u64,
    mut budget: Budget,
) -> Vec<Charge> {
    let mut pinned = Vec::new();
    for v in versions {
        if pinned.len() == MAX_PINNED_COMPARISONS as usize || budget.comparisons == 0 {
            break;
        }
        if v.latest {
            continue;
        }
        if let Some(cost) = v
            .bytes
            .checked_add(candidate_bytes)
            .filter(|&cost| cost <= budget.bytes)
        {
            budget.bytes -= cost;
            budget.comparisons -= 1;
            pinned.push(Charge { id: v.id, budget });
        }
    }
    pinned
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    candidate_digest: String,
    rules_version: String,
    baseline_id: String,
    baseline_digest: String,
    versions: Vec<Outcome>,
    pins: Vec<Edge>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Outcome {
    version_id: String,
    digest: String,
    latest: bool,
    compatibility: String,
    reason: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Edge {
    edge_id: String,
    version_id: String,
    environment: String,
    consumer_id: String,
}
pub fn evidence_digest(mut evidence: Evidence) -> String {
    // Identifiers are UUIDs. Stable ordering keeps earlier approved proposals usable after migration.
    evidence
        .versions
        .sort_by(|a, b| a.version_id.cmp(&b.version_id));
    evidence.pins.sort_by(|a, b| a.edge_id.cmp(&b.edge_id));
    let versions: Vec<Value> = evidence
        .versions
        .into_iter()
        .map(|v| json!([v.version_id, v.digest, v.latest, v.compatibility, v.reason]))
        .collect();
    let pins: Vec<Value> = evidence
        .pins
        .into_iter()
        .map(|p| json!([p.edge_id, p.version_id, p.environment, p.consumer_id]))
        .collect();
    let canon = json!({"candidate":evidence.candidate_digest,"rules":evidence.rules_version,"baseline":[evidence.baseline_id,evidence.baseline_digest],
        "versions":versions,"pins":pins});
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(
            &ring::digest::SHA256,
            ordinary(&canon).as_bytes()
        ))
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_evidence_from_an_existing_approval() {
        let value = json!({"candidateDigest":"sha256:c","rulesVersion":"v1","baselineId":"z","baselineDigest":"sha256:z",
            "versions":[{"versionId":"z","digest":"sha256:z","latest":true,"compatibility":"compatible","reason":null},
                        {"versionId":"a","digest":"sha256:a","latest":false,"compatibility":"unknown","reason":"comparison_limit"}],
            "pins":[{"edgeId":"b","versionId":"a","environment":"production","consumerId":"b"},
                    {"edgeId":"a","versionId":"z","environment":"development","consumerId":"a"}]});
        assert_eq!(
            evidence_digest(serde_json::from_value(value).unwrap()),
            "sha256:c5788e7bd3fcb1aa27e3883e96178b69c99e9a4d84774b306b5f11382edba403"
        );
    }

    #[test]
    fn skips_expensive_versions_and_debits_only_selected_pins() {
        let rows = serde_json::from_value(json!([
            {"id":"latest","latest":true,"bytes":15},{"id":"too-large","latest":false,"bytes":100},
            {"id":"first","latest":false,"bytes":4},{"id":"second","latest":false,"bytes":6},
            {"id":"exhausted","latest":false,"bytes":1}
        ]))
        .unwrap();
        let charges = select(
            rows,
            2,
            Budget {
                bytes: 14,
                comparisons: 2,
            },
        );
        assert_eq!(
            serde_json::to_value(charges).unwrap(),
            json!([
                {"id":"first","budget":{"comparisons":1,"bytes":8}},{"id":"second","budget":{"comparisons":0,"bytes":0}}
            ])
        );
    }
}
