//! Cowork 21b: per-operation qualification evidence for Slack, Discord and corporate WeCom
//! (docs/design/cowork/BATCH7.md §21b, ADR-0232, ADR-0248).
//!
//! Reviewed release evidence lives in a **versioned manifest** compiled into the build
//! (`qualification.json`), one entry per provider and operation, with opaque receipt references
//! only. Two kinds of evidence are kept apart:
//!
//! - `standIn`: the provider's qualification suite against the loopback stand-in. It is always
//!   labelled as such and never qualifies anything.
//! - `live`: a run of the deployed adapter against an authorized real workspace, server or
//!   corporate application. Until one is recorded the entry names its missing prerequisite.
//!
//! Eligibility is enforced **at use**, not at review: a live pass counts only while the adapter
//! build, the account's verified external identity and its credential references are those the
//! evidence was recorded with. Any drift turns the record back to `not_run`
//! (`evidence_invalidated`) and names the cause. A credential probe never promotes a provider:
//! each operation stands on its own entry.
use super::{ADAPTER_BUILD, Operation, Provider, QState, qualification};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::OnceLock;

const MANIFEST: &str = include_str!("qualification.json");
const MANIFEST_VERSION: u32 = 1;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    manifest_version: u32,
    entries: Vec<Entry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    provider: String,
    operation: String,
    stand_in: Option<StandIn>,
    live: Live,
    limits: Vec<String>,
    invalidated_by: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StandIn {
    suite: String,
    result: String,
    recorded_on: String,
    adapter_build: String,
    owner: String,
    receipts: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Live {
    /// `passed`, `not_run` or `blocked`.
    result: String,
    missing_prerequisite: Option<String>,
    recorded_on: Option<String>,
    adapter_build: Option<String>,
    owner: Option<String>,
    /// The verified external account the run used (never shown; compared at use).
    external_account_id: Option<String>,
    /// SHA-256 of the account's credential references at the run (compared at use).
    credential_digest: Option<String>,
    /// The authorized test scope (account and destination), as recorded by the operator.
    scope: Option<String>,
    receipts: Vec<String>,
}

fn manifest() -> &'static Manifest {
    static M: OnceLock<Manifest> = OnceLock::new();
    M.get_or_init(|| {
        let m: Manifest = serde_json::from_str(MANIFEST).expect("qualification manifest");
        assert_eq!(m.manifest_version, MANIFEST_VERSION);
        m
    })
}

/// What the account looks like now, for eligibility at use.
pub(in crate::resources::channels) struct Facts<'a> {
    pub verified: bool,
    pub external: Option<&'a str>,
    pub refs: &'a [String],
}

/// SHA-256 of an account's credential references, in role order.
pub(in crate::resources::channels) fn credential_digest(refs: &[String]) -> String {
    hex::encode(ring::digest::digest(
        &ring::digest::SHA256,
        refs.join("\n").as_bytes(),
    ))
}

/// Why recorded live evidence no longer applies, if it does not.
fn invalidation(live: &Live, facts: Option<&Facts<'_>>, build: &str) -> Option<&'static str> {
    if live.adapter_build.as_deref() != Some(build) {
        return Some("build");
    }
    let Some(f) = facts.filter(|f| f.verified) else {
        return Some("identity");
    };
    if f.external.is_none() || f.external != live.external_account_id.as_deref() {
        return Some("identity");
    }
    if live.credential_digest.as_deref() != Some(credential_digest(f.refs).as_str()) {
        return Some("credential");
    }
    None
}

fn record(
    p: Provider,
    op: Operation,
    entry: Option<&Entry>,
    facts: Option<&Facts<'_>>,
    build: &str,
) -> Value {
    let (base, base_reason) = qualification(p, op);
    let mut state = base;
    let mut reason = base_reason;
    let evidence = entry.map(|e| {
        let passed = e.live.result == "passed";
        let invalid = passed
            .then(|| invalidation(&e.live, facts, build))
            .flatten();
        if passed && base == QState::NotRun {
            (state, reason) = match invalid {
                None => (QState::Qualified, "live_evidence_current"),
                Some(_) => (QState::NotRun, "evidence_invalidated"),
            };
        }
        json!({
            "manifestVersion": MANIFEST_VERSION,
            "standIn": e.stand_in.as_ref().map(|s| json!({
                "suite": s.suite,
                "result": s.result,
                "recordedOn": s.recorded_on,
                "adapterBuild": s.adapter_build,
                "transport": "loopback_stand_in",
                "owner": s.owner,
                "receipts": s.receipts,
                "current": s.adapter_build == build,
                "qualifies": false,
            })),
            "live": {
                "result": e.live.result,
                "missingPrerequisite": e.live.missing_prerequisite,
                "recordedOn": e.live.recorded_on,
                "adapterBuild": e.live.adapter_build,
                "transport": if passed { json!("provider_api") } else { Value::Null },
                "owner": e.live.owner,
                "scope": e.live.scope,
                "receipts": e.live.receipts,
                "current": passed && invalid.is_none(),
                "invalidation": invalid,
            },
            "limits": e.limits,
            "invalidatedBy": e.invalidated_by,
        })
    });
    json!({
        "provider": p.as_str(),
        "operation": op.as_str(),
        "state": state.as_str(),
        "reason": reason,
        // Live transport selection is not part of this slice: nothing is enabled for live use.
        "liveEnabled": false,
        "adapterBuild": build,
        "evidence": evidence,
    })
}

/// Every qualification record of one provider, with its manifest evidence, judged against the
/// account as it is now.
pub(in crate::resources::channels) fn records(
    p: Provider,
    facts: Option<&Facts<'_>>,
) -> Vec<Value> {
    let m = manifest();
    Operation::ALL
        .into_iter()
        .map(|op| {
            let entry = m
                .entries
                .iter()
                .find(|e| e.provider == p.as_str() && e.operation == op.as_str());
            record(p, op, entry, facts, ADAPTER_BUILD)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_covers_each_claimed_provider_and_operation_once() {
        let m = manifest();
        for p in [Provider::Slack, Provider::Discord, Provider::Wecom] {
            for op in Operation::ALL {
                let n = m
                    .entries
                    .iter()
                    .filter(|e| e.provider == p.as_str() && e.operation == op.as_str())
                    .count();
                assert_eq!(n, 1, "{} {}", p.as_str(), op.as_str());
            }
        }
        assert_eq!(m.entries.len(), 18);
        for e in &m.entries {
            assert!(Provider::parse(&e.provider).is_some());
            assert!(Operation::parse(&e.operation).is_some());
            assert!(["passed", "not_run", "blocked"].contains(&e.live.result.as_str()));
            // No live account was available for this build: nothing claims a live pass, and
            // each live entry names what is missing.
            assert_ne!(e.live.result, "passed");
            assert!(e.live.missing_prerequisite.is_some());
            if let Some(s) = &e.stand_in {
                assert!(["passed", "failed"].contains(&s.result.as_str()));
                assert!(!s.receipts.is_empty());
            }
            for k in &e.invalidated_by {
                assert!(["identity", "credential", "scope", "build"].contains(&k.as_str()));
            }
        }
    }

    #[test]
    fn no_record_is_qualified_at_this_build() {
        for p in Provider::ALL {
            for r in records(p, None) {
                assert_ne!(r["state"], "qualified");
                assert_eq!(r["liveEnabled"], false);
            }
        }
        let lark = records(Provider::Lark, None);
        assert!(lark.iter().all(|r| r["evidence"].is_null()));
        let slack = records(Provider::Slack, None);
        assert_eq!(
            slack[0]["evidence"]["standIn"]["transport"],
            "loopback_stand_in"
        );
        assert_eq!(slack[0]["evidence"]["standIn"]["qualifies"], false);
    }

    fn live_entry(build: &str) -> Entry {
        Entry {
            provider: "slack".into(),
            operation: "text_delivery".into(),
            stand_in: None,
            live: Live {
                result: "passed".into(),
                missing_prerequisite: None,
                recorded_on: Some("2026-12-08".into()),
                adapter_build: Some(build.into()),
                owner: Some("operator".into()),
                external_account_id: Some("T1".into()),
                credential_digest: Some(credential_digest(&["env:A".into(), "env:B".into()])),
                scope: Some("workspace T1, DM D1".into()),
                receipts: vec!["D1:1.2".into()],
            },
            limits: vec![],
            invalidated_by: vec!["identity".into(), "credential".into(), "build".into()],
        }
    }

    fn facts<'a>(external: &'a str, refs: &'a [String]) -> Facts<'a> {
        Facts {
            verified: true,
            external: Some(external),
            refs,
        }
    }

    #[test]
    fn live_evidence_counts_only_while_build_identity_and_credentials_match() {
        let refs = vec!["env:A".to_owned(), "env:B".to_owned()];
        let rotated = vec!["env:A".to_owned(), "env:C".to_owned()];
        let now = facts;
        let refs = refs.as_slice();
        let e = live_entry("b1");
        let r = record(
            Provider::Slack,
            Operation::TextDelivery,
            Some(&e),
            Some(&now("T1", refs)),
            "b1",
        );
        assert_eq!(
            (r["state"].as_str(), r["reason"].as_str()),
            (Some("qualified"), Some("live_evidence_current"))
        );
        assert_eq!(r["evidence"]["live"]["current"], true);
        // Never enabled from here: live transport is a separate decision.
        assert_eq!(r["liveEnabled"], false);

        let drift = |r: Value| {
            (
                r["state"].clone(),
                r["evidence"]["live"]["invalidation"].clone(),
            )
        };
        assert_eq!(
            drift(record(
                Provider::Slack,
                Operation::TextDelivery,
                Some(&e),
                Some(&now("T1", refs)),
                "b2"
            )),
            (json!("not_run"), json!("build"))
        );
        assert_eq!(
            drift(record(
                Provider::Slack,
                Operation::TextDelivery,
                Some(&e),
                Some(&now("T2", refs)),
                "b1"
            )),
            (json!("not_run"), json!("identity"))
        );
        assert_eq!(
            drift(record(
                Provider::Slack,
                Operation::TextDelivery,
                Some(&e),
                Some(&now("T1", &rotated)),
                "b1"
            )),
            (json!("not_run"), json!("credential"))
        );
        assert_eq!(
            drift(record(
                Provider::Slack,
                Operation::TextDelivery,
                Some(&e),
                None,
                "b1"
            )),
            (json!("not_run"), json!("identity"))
        );
        let unverified = Facts {
            verified: false,
            external: Some("T1"),
            refs,
        };
        assert_eq!(
            drift(record(
                Provider::Slack,
                Operation::TextDelivery,
                Some(&e),
                Some(&unverified),
                "b1"
            )),
            (json!("not_run"), json!("identity"))
        );
        // An operation the build does not support stays unsupported whatever was recorded.
        let r = record(
            Provider::Slack,
            Operation::ImageReturn,
            Some(&e),
            Some(&now("T1", refs)),
            "b1",
        );
        assert_eq!(r["state"], "unsupported");
    }
}
