//! The reviewed role catalog (Cowork 23f): the canonical role manifest reconciled against the
//! pinned upstream assistant definitions, the operation manifests its roles depend on, and the
//! release-evidence index of role workloads. All four are versioned files under
//! `docs/design/cowork/manifests/`, compiled into the binary so a release serves exactly what was
//! reviewed. Development and test may point `AICOS_ROLE_MANIFEST_DIR` at another directory with
//! the same four files (fixtures for the integration tests); production ignores it.
use aicos_js_json::stringify::canonical;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashSet, sync::LazyLock};

const ROLES: &str = include_str!("../../../../../../docs/design/cowork/manifests/roles.json");
const TOOLS_FORMATS: &str =
    include_str!("../../../../../../docs/design/cowork/manifests/tools-formats.json");
const PROVIDERS: &str = include_str!(
    "../../../../../../docs/design/cowork/manifests/providers-harnesses-channels.json"
);
const EVIDENCE: &str =
    include_str!("../../../../../../docs/design/cowork/manifests/role-evidence.json");

static DIGEST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^sha256:[0-9a-f]{64}$").unwrap());
static ROLE_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,62}$").unwrap());
/// `BLUEPRINT_KEY_PATTERN` (packages/domain/src/blueprints.ts).
static KEY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z_]+:[A-Za-z0-9._:/-]{1,280}$").unwrap());
static UUID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").unwrap()
});

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Roles {
    pub(super) manifest: String,
    pub(super) version: u32,
    pub(super) recorded_at: String,
    pub(super) owner: String,
    pub(super) baseline: Baseline,
    pub(super) source: SourcePin,
    pub(super) roles: Vec<Role>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Baseline {
    pub(super) product: String,
    pub(super) release: String,
    pub(super) commit: String,
}

/// The exact upstream assistant-definition file the roles were reconciled against.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SourcePin {
    pub(super) repository: String,
    pub(super) path: String,
    pub(super) commit: String,
    pub(super) committed_at: String,
    pub(super) digest: String,
    pub(super) manifest_version: String,
    pub(super) count: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Role {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) audit_name: String,
    pub(super) family: String,
    pub(super) sort_order: i64,
    pub(super) upstream: Upstream,
    /// The installable local template revision this role is bound to, or none yet.
    pub(super) local: Option<Local>,
    pub(super) workload: Workload,
    pub(super) operations: Vec<String>,
    pub(super) invalidators: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Upstream {
    pub(super) rule_file: String,
    pub(super) rule_digest: String,
    pub(super) skills: Vec<String>,
    pub(super) agent_ref: String,
}

/// A blueprint role (`roleKey`) whose instructions hash to `rulesDigest`, hired with these exact
/// skill revisions active in the destination.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Local {
    pub(super) role_key: String,
    pub(super) rules_digest: String,
    pub(super) skills: Vec<SkillPin>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SkillPin {
    pub(super) key: String,
    pub(super) digest: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Workload {
    pub(super) id: String,
    pub(super) task: String,
    pub(super) criterion: String,
    pub(super) accepted_output: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Operations {
    pub(super) manifest: String,
    pub(super) version: u32,
    pub(super) recorded_at: String,
    pub(super) entries: Vec<Operation>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Operation {
    pub(super) id: String,
    pub(super) label: String,
    pub(super) owner_slice: String,
    pub(super) status: OpStatus,
    pub(super) blocker: Option<String>,
    pub(super) evidence: Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum OpStatus {
    Qualified,
    NotQualified,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct EvidenceIndex {
    pub(super) index: String,
    pub(super) version: u32,
    pub(super) recorded_at: String,
    pub(super) note: Option<String>,
    pub(super) entries: Vec<Evidence>,
}

/// One workload exercise of one role revision.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Evidence {
    pub(super) id: String,
    pub(super) role: String,
    /// The role revision exercised (see `revision`).
    pub(super) revision: String,
    pub(super) outcome: Outcome,
    /// `YYYY-MM-DD`.
    pub(super) recorded_at: String,
    pub(super) owner: String,
    pub(super) environment: String,
    pub(super) output_digest: Option<String>,
    pub(super) reader: Reader,
    pub(super) references: References,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Outcome {
    Passed,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Reader {
    pub(super) name: String,
    pub(super) version: String,
    /// `passed`, `failed`, or `notRequired` when the claim needs no independent reader.
    pub(super) outcome: String,
    pub(super) observed: Option<String>,
}

/// Records of the company the evidence was recorded in. Shown only to a caller of that company.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct References {
    pub(super) task_id: Option<String>,
    pub(super) run_id: Option<String>,
    pub(super) production_job_id: Option<String>,
    pub(super) reader_receipt_id: Option<String>,
}

/// The reviewed catalog: roles, operations of both dependency manifests, evidence.
#[derive(Debug, Clone)]
pub(super) struct Catalog {
    pub(super) roles: Roles,
    pub(super) operations: Vec<Operation>,
    pub(super) evidence: Vec<Evidence>,
    /// Identity, version and date of every file served: both operation manifests, then the index.
    pub(super) files: Vec<Value>,
}

impl Catalog {
    pub(super) fn operation(&self, id: &str) -> Option<&Operation> {
        self.operations.iter().find(|o| o.id == id)
    }
}

impl Role {
    /// The role revision: what a workload qualifies. Any change to the upstream definition, the
    /// local rules or a required skill revision is a new revision with no evidence.
    pub(super) fn revision(&self, source: &SourcePin) -> Option<String> {
        let local = self.local.as_ref()?;
        let mut skills: Vec<_> = local
            .skills
            .iter()
            .map(|s| json!({"key": s.key, "digest": s.digest}))
            .collect();
        skills.sort_by_key(canonical);
        Some(aicos_workspace::revision(
            canonical(&json!({
                "id": self.id,
                "sourceCommit": source.commit,
                "sourceDigest": source.digest,
                "ruleDigest": self.upstream.rule_digest,
                "roleKey": local.role_key,
                "rulesDigest": local.rules_digest,
                "skills": skills,
            }))
            .as_bytes(),
        ))
    }
}

fn date(s: &str) -> bool {
    s.len() == 10
        && s.bytes().enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        })
}

/// Parse and check the four files; every rule here is a reason the catalog is not served.
pub(super) fn parse(
    roles: &str,
    tools_formats: &str,
    providers: &str,
    evidence: &str,
) -> Result<Catalog, String> {
    let roles: Roles = serde_json::from_str(roles).map_err(|e| format!("roles: {e}"))?;
    let tf: Operations =
        serde_json::from_str(tools_formats).map_err(|e| format!("tools-formats: {e}"))?;
    let ph: Operations = serde_json::from_str(providers).map_err(|e| format!("providers: {e}"))?;
    let ev: EvidenceIndex = serde_json::from_str(evidence).map_err(|e| format!("evidence: {e}"))?;
    if roles.manifest != "cowork-roles"
        || tf.manifest != "cowork-tools-formats"
        || ph.manifest != "cowork-providers-harnesses-channels"
        || ev.index != "cowork-role-evidence"
    {
        return Err("a manifest has the wrong identity".into());
    }
    if !DIGEST.is_match(&roles.source.digest) || roles.source.commit.len() != 40 {
        return Err("the upstream source pin is not exact".into());
    }
    if roles.roles.len() != roles.source.count {
        return Err(format!(
            "{} roles reconciled, but the pinned source has {}",
            roles.roles.len(),
            roles.source.count
        ));
    }
    let mut ids = HashSet::new();
    let mut keys = HashSet::new();
    let files = vec![
        json!({"id": tf.manifest, "version": tf.version, "recordedAt": tf.recorded_at, "note": null}),
        json!({"id": ph.manifest, "version": ph.version, "recordedAt": ph.recorded_at, "note": null}),
        json!({"id": ev.index, "version": ev.version, "recordedAt": ev.recorded_at, "note": ev.note}),
    ];
    let operations: Vec<Operation> = tf.entries.into_iter().chain(ph.entries).collect();
    let mut op_ids = HashSet::new();
    for o in &operations {
        if !op_ids.insert(o.id.as_str()) {
            return Err(format!("operation {} is listed twice", o.id));
        }
        if (o.status == OpStatus::NotQualified) != o.blocker.is_some()
            || (o.status == OpStatus::Qualified) != o.evidence.is_some()
        {
            return Err(format!(
                "operation {} must carry a blocker or evidence, matching its status",
                o.id
            ));
        }
    }
    for r in &roles.roles {
        if !ROLE_ID.is_match(&r.id) || !ids.insert(r.id.as_str()) {
            return Err(format!("role id {} is malformed or repeated", r.id));
        }
        if !DIGEST.is_match(&r.upstream.rule_digest) {
            return Err(format!("role {} has no exact upstream rule digest", r.id));
        }
        if r.operations.is_empty() {
            return Err(format!("role {} names no required operation", r.id));
        }
        if let Some(o) = r.operations.iter().find(|o| !op_ids.contains(o.as_str())) {
            return Err(format!("role {} depends on unknown operation {o}", r.id));
        }
        if let Some(l) = &r.local
            && (!KEY.is_match(&l.role_key)
                || !DIGEST.is_match(&l.rules_digest)
                || l.skills.iter().any(|s| !DIGEST.is_match(&s.digest))
                || !keys.insert(l.role_key.as_str()))
        {
            return Err(format!(
                "role {} has a malformed or shared local binding",
                r.id
            ));
        }
    }
    let mut seen: Vec<&Evidence> = Vec::new();
    let mut evidence = Vec::new();
    for e in &ev.entries {
        if let Some(prev) = seen.iter().find(|p| p.id == e.id) {
            if *prev != e {
                return Err(format!(
                    "evidence {} is recorded twice with different facts",
                    e.id
                ));
            }
            continue; // an identical duplicate capture counts once
        }
        let refs = [
            &e.references.task_id,
            &e.references.run_id,
            &e.references.production_job_id,
            &e.references.reader_receipt_id,
        ];
        if !ids.contains(e.role.as_str())
            || !DIGEST.is_match(&e.revision)
            || !date(&e.recorded_at)
            || e.output_digest
                .as_ref()
                .is_some_and(|d| !DIGEST.is_match(d))
            || !matches!(
                e.reader.outcome.as_str(),
                "passed" | "failed" | "notRequired"
            )
            || refs
                .iter()
                .any(|r| r.as_ref().is_some_and(|r| !UUID.is_match(r)))
        {
            return Err(format!("evidence {} is malformed", e.id));
        }
        seen.push(e);
        evidence.push(e.clone());
    }
    Ok(Catalog {
        roles,
        operations,
        evidence,
        files,
    })
}

fn override_dir() -> Option<String> {
    let dev = matches!(
        std::env::var("NODE_ENV").as_deref(),
        Ok("development" | "test")
    );
    std::env::var("AICOS_ROLE_MANIFEST_DIR")
        .ok()
        .filter(|d| dev && !d.is_empty())
}

fn load() -> Result<Catalog, String> {
    match override_dir() {
        None => parse(ROLES, TOOLS_FORMATS, PROVIDERS, EVIDENCE),
        Some(dir) => {
            let read = |name: &str| {
                std::fs::read_to_string(format!("{dir}/{name}")).map_err(|e| format!("{name}: {e}"))
            };
            parse(
                &read("roles.json")?,
                &read("tools-formats.json")?,
                &read("providers-harnesses-channels.json")?,
                &read("role-evidence.json")?,
            )
        }
    }
}

/// The catalog this process serves, or why it cannot serve one.
pub(super) fn catalog() -> Result<&'static Catalog, &'static str> {
    static CATALOG: LazyLock<Result<Catalog, String>> = LazyLock::new(|| {
        let c = load();
        if let Err(e) = &c {
            eprintln!("the role catalog could not be loaded: {e}");
        }
        c
    });
    CATALOG.as_ref().map_err(String::as_str)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shipped() -> Catalog {
        parse(ROLES, TOOLS_FORMATS, PROVIDERS, EVIDENCE).expect("the shipped catalog parses")
    }

    #[test]
    fn the_shipped_manifest_reconciles_all_21_upstream_roles() {
        let c = shipped();
        assert_eq!(c.roles.roles.len(), 21);
        assert_eq!(c.roles.source.count, 21);
        assert_eq!(
            c.roles.source.commit,
            "3e30b02e021642ea116b68abc441bca0b91c60f3"
        );
        assert_eq!(c.roles.baseline.release, "v2.2.2");
        let ids: HashSet<_> = c.roles.roles.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids.len(), 21);
        for audit in [
            "Word Creator",
            "PPT Creator",
            "Excel Creator",
            "Morph PPT",
            "Morph PPT 3D",
            "Pitch Deck",
            "Dashboard",
            "Academic Paper",
            "Financial Model",
            "OpenClaw Setup",
            "Cowork",
            "3D Game",
            "UI/UX Pro Max",
            "Planning with Files",
            "HUMAN 3.0 Coach",
            "Social Job Publisher",
            "moltbook",
            "Beautiful Mermaid",
            "Story Roleplay",
            "Word Form Creator",
            "AionUi Butler",
        ] {
            assert!(
                c.roles.roles.iter().any(|r| r.audit_name == audit),
                "{audit} is not mapped"
            );
        }
    }

    #[test]
    fn shipped_evidence_matches_the_bound_role_revisions() {
        let c = shipped();
        assert_eq!(c.evidence.len(), 2);
        for e in &c.evidence {
            let role = c.roles.roles.iter().find(|r| r.id == e.role).unwrap();
            assert_eq!(role.revision(&c.roles.source).as_ref(), Some(&e.revision));
        }
        let qualified: HashSet<_> = c
            .operations
            .iter()
            .filter(|o| o.status == OpStatus::Qualified)
            .map(|o| o.id.as_str())
            .collect();
        assert_eq!(
            qualified,
            HashSet::from([
                "providers:model.qualified-route",
                "tools:governed-task",
                "tools:pinned-file-plan"
            ])
        );
    }

    #[test]
    fn malformed_catalogs_are_refused() {
        let roles: Value = serde_json::from_str(ROLES).unwrap();
        let check = |r: &Value, ev: &str| parse(&r.to_string(), TOOLS_FORMATS, PROVIDERS, ev);
        assert!(check(&roles, EVIDENCE).is_ok());

        let mut dup = roles.clone();
        dup["roles"][1]["id"] = dup["roles"][0]["id"].clone();
        assert!(check(&dup, EVIDENCE).unwrap_err().contains("repeated"));

        let mut short = roles.clone();
        short["roles"].as_array_mut().unwrap().pop();
        assert!(check(&short, EVIDENCE).unwrap_err().contains("20 roles"));

        let mut unknown = roles.clone();
        unknown["roles"][0]["operations"] = json!(["formats:nope"]);
        assert!(
            check(&unknown, EVIDENCE)
                .unwrap_err()
                .contains("unknown operation")
        );

        let mut extra = roles.clone();
        extra["roles"][0]["surprise"] = json!(1);
        assert!(check(&extra, EVIDENCE).is_err());

        let mut shared = roles.clone();
        let local = json!({"roleKey":"agent:x","rulesDigest":format!("sha256:{}", "a".repeat(64)),"skills":[]});
        shared["roles"][0]["local"] = local.clone();
        shared["roles"][1]["local"] = local;
        assert!(check(&shared, EVIDENCE).unwrap_err().contains("binding"));

        let entry = json!({"id":"e1","role":"cowork","revision":format!("sha256:{}", "b".repeat(64)),
            "outcome":"passed","recordedAt":"2026-12-08","owner":"ops","environment":"host",
            "outputDigest":null,"reader":{"name":"r","version":"1","outcome":"passed","observed":null},
            "references":{"taskId":null,"runId":null,"productionJobId":null,"readerReceiptId":null}});
        let ev = |entries: Value| {
            json!({"index":"cowork-role-evidence","version":1,"recordedAt":"2026-12-08","note":null,"entries":entries})
                .to_string()
        };
        // An identical duplicate capture is counted once; a conflicting one is refused.
        let twice = check(&roles, &ev(json!([entry.clone(), entry.clone()]))).unwrap();
        assert_eq!(twice.evidence.len(), 1);
        let mut other = entry.clone();
        other["outcome"] = json!("failed");
        assert!(check(&roles, &ev(json!([entry.clone(), other]))).is_err());
        let mut foreign = entry.clone();
        foreign["references"]["taskId"] = json!("not-a-uuid");
        assert!(check(&roles, &ev(json!([foreign]))).is_err());
        let mut stray = entry;
        stray["role"] = json!("not-a-role");
        assert!(check(&roles, &ev(json!([stray]))).is_err());
    }

    #[test]
    fn a_revision_changes_with_rules_skills_or_source() {
        let c = shipped();
        let mut r = c.roles.roles[0].clone();
        assert_eq!(r.revision(&c.roles.source), None);
        r.local = Some(Local {
            role_key: "agent:butler".into(),
            rules_digest: format!("sha256:{}", "a".repeat(64)),
            skills: vec![],
        });
        let a = r.revision(&c.roles.source).unwrap();
        assert!(DIGEST.is_match(&a));
        let mut changed = r.clone();
        changed.local.as_mut().unwrap().rules_digest = format!("sha256:{}", "c".repeat(64));
        assert_ne!(changed.revision(&c.roles.source).unwrap(), a);
        let mut skilled = r.clone();
        skilled.local.as_mut().unwrap().skills.push(SkillPin {
            key: "mermaid".into(),
            digest: format!("sha256:{}", "d".repeat(64)),
        });
        assert_ne!(skilled.revision(&c.roles.source).unwrap(), a);
        let mut source = c.roles.source.clone();
        source.commit = "0".repeat(40);
        assert_ne!(r.revision(&source).unwrap(), a);
    }
}
