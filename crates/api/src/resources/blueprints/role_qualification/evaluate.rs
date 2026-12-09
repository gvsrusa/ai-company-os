//! What the catalog and the destination say about one canonical role, as pure functions:
//! qualification of the role revision (catalog only), installability in the destination
//! (database facts read by the handler), and the caller's hire authority.
use super::manifest::{Catalog, Evidence, OpStatus, Outcome, Role};
use serde_json::{Value, json};

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Blocker {
    pub(super) code: &'static str,
    pub(super) detail: String,
}
impl Blocker {
    fn new(code: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
        }
    }
    pub(super) fn body(&self) -> Value {
        json!({"code": self.code, "detail": self.detail})
    }
}

/// The qualification of a role's current revision.
#[derive(Debug)]
pub(super) struct Qualification<'a> {
    pub(super) revision: Option<String>,
    pub(super) qualified: bool,
    /// The evidence that decides it: the latest exercise of this exact revision.
    pub(super) evidence: Option<&'a Evidence>,
    pub(super) blockers: Vec<Blocker>,
}

pub(super) fn qualify<'a>(catalog: &'a Catalog, role: &Role) -> Qualification<'a> {
    let mut blockers = Vec::new();
    let revision = role.revision(&catalog.roles.source);
    if revision.is_none() {
        blockers.push(Blocker::new(
            "no_local_template",
            "No local template revision is pinned for this role, so there is no revision to exercise or install.",
        ));
    }
    for id in &role.operations {
        match catalog.operation(id) {
            Some(o) if o.status == OpStatus::Qualified => {}
            Some(o) => blockers.push(Blocker::new(
                "operation_not_qualified",
                format!(
                    "{}: {}",
                    o.label,
                    o.blocker.as_deref().unwrap_or("not yet qualified.")
                ),
            )),
            None => blockers.push(Blocker::new(
                "operation_not_qualified",
                format!("{id}: not in the operation manifests."),
            )),
        }
    }
    let mut evidence = None;
    if let Some(rev) = &revision {
        let mine: Vec<&Evidence> = catalog
            .evidence
            .iter()
            .filter(|e| e.role == role.id)
            .collect();
        let mut exact: Vec<&Evidence> = mine
            .iter()
            .copied()
            .filter(|e| &e.revision == rev)
            .collect();
        // Latest first; on the same day a failure outranks a pass.
        exact.sort_by(|a, b| {
            b.recorded_at
                .cmp(&a.recorded_at)
                .then_with(|| (a.outcome == Outcome::Passed).cmp(&(b.outcome == Outcome::Passed)))
        });
        match exact.first() {
            None if !mine.is_empty() => blockers.push(Blocker::new(
                "evidence_other_revision",
                "Workload evidence was recorded for another revision of this role; the current revision has none.",
            )),
            None => blockers.push(Blocker::new(
                "no_evidence",
                format!(
                    "No workload evidence is recorded for this revision ({}).",
                    role.workload.id
                ),
            )),
            Some(latest) => {
                evidence = Some(*latest);
                if latest.outcome == Outcome::Failed {
                    if exact[1..].iter().any(|e| e.outcome == Outcome::Passed) {
                        blockers.push(Blocker::new(
                            "evidence_superseded",
                            format!(
                                "An earlier pass was superseded by a failed exercise on {}.",
                                latest.recorded_at
                            ),
                        ));
                    } else {
                        blockers.push(Blocker::new(
                            "evidence_failed",
                            format!("The workload failed on {}.", latest.recorded_at),
                        ));
                    }
                } else if latest.reader.outcome == "failed" {
                    blockers.push(Blocker::new(
                        "reader_check_failed",
                        format!(
                            "The independent check with {} {} failed.",
                            latest.reader.name, latest.reader.version
                        ),
                    ));
                }
            }
        }
    }
    Qualification {
        qualified: blockers.is_empty(),
        revision,
        evidence,
        blockers,
    }
}

/// A visible blueprint revision bound to the role, with the destination preview's verdict.
#[derive(Debug, Clone)]
pub(super) struct Found {
    pub(super) blueprint_id: String,
    pub(super) blueprint_name: String,
    pub(super) version_id: String,
    pub(super) version_number: i32,
    pub(super) role_key: String,
    /// `ready`, `alreadyInstalled` or `blocked` (role-hire preview).
    pub(super) disposition: &'static str,
    pub(super) existing: Option<String>,
    pub(super) conflicts: Vec<String>,
    pub(super) route_allowed: bool,
    pub(super) denied_tools: Vec<String>,
}

#[derive(Debug, Clone)]
pub(super) enum Template {
    Unbound,
    NotVisible,
    RulesChanged {
        blueprint_name: String,
        version_number: i32,
    },
    Found(Found),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SkillState {
    Active,
    Revoked,
    Missing,
}

pub(super) struct Destination {
    pub(super) template: Template,
    /// Each pinned skill of the binding and its state in the destination.
    pub(super) skills: Vec<(String, SkillState)>,
}

pub(super) struct Installability {
    /// `installable`, `installed` or `notInstallable`.
    pub(super) state: &'static str,
    pub(super) template: Value,
    pub(super) blockers: Vec<Blocker>,
}

pub(super) fn install(role: &Role, dest: &Destination) -> Installability {
    let mut blockers = Vec::new();
    let key = role.local.as_ref().map_or("", |l| l.role_key.as_str());
    let mut template = Value::Null;
    let mut installed = false;
    match &dest.template {
        Template::Unbound => blockers.push(Blocker::new(
            "no_local_template",
            "No local template revision is pinned for this role.",
        )),
        Template::NotVisible => blockers.push(Blocker::new(
            "template_not_visible",
            format!("No blueprint revision you can see has the role {key} with the pinned rules."),
        )),
        Template::RulesChanged {
            blueprint_name,
            version_number,
        } => blockers.push(Blocker::new(
            "rules_changed",
            format!(
                "Revision {version_number} of {blueprint_name} has the role {key}, but its rules differ from the qualified rules."
            ),
        )),
        Template::Found(f) => {
            template = json!({"blueprintId": f.blueprint_id, "blueprintName": f.blueprint_name,
                "versionId": f.version_id, "versionNumber": f.version_number, "roleKey": f.role_key,
                "existingAgentId": f.existing});
            installed = f.disposition == "alreadyInstalled";
            for c in &f.conflicts {
                blockers.push(Blocker::new("hire_conflict", c.clone()));
            }
            if !f.route_allowed {
                blockers.push(Blocker::new(
                    "route_denied",
                    "None of its model routes is allowed by this company's execution policy.",
                ));
            }
            for t in &f.denied_tools {
                blockers.push(Blocker::new(
                    "tool_denied",
                    format!("{t}: required, but not allowed by this company's execution policy."),
                ));
            }
        }
    }
    for (skill, state) in &dest.skills {
        match state {
            SkillState::Active => {}
            SkillState::Revoked => blockers.push(Blocker::new(
                "skill_revoked",
                format!("The required skill {skill} revision is revoked in this company."),
            )),
            SkillState::Missing => blockers.push(Blocker::new(
                "skill_missing",
                format!("The required skill {skill} revision is not active in this company."),
            )),
        }
    }
    Installability {
        state: match (blockers.is_empty(), installed) {
            (false, _) => "notInstallable",
            (true, true) => "installed",
            (true, false) => "installable",
        },
        template,
        blockers,
    }
}

#[cfg(test)]
mod tests {
    use super::super::manifest::{Local, References, SkillPin, parse};
    use super::*;

    const ROLES: &str = include_str!("../../../../../../docs/design/cowork/manifests/roles.json");
    const TF: &str =
        include_str!("../../../../../../docs/design/cowork/manifests/tools-formats.json");
    const PH: &str = include_str!(
        "../../../../../../docs/design/cowork/manifests/providers-harnesses-channels.json"
    );
    const EV: &str =
        include_str!("../../../../../../docs/design/cowork/manifests/role-evidence.json");

    fn digest(c: char) -> String {
        format!("sha256:{}", c.to_string().repeat(64))
    }

    /// The shipped catalog with `excel-creator` bound and every operation qualified.
    fn bound() -> (Catalog, usize) {
        let mut c = parse(ROLES, TF, PH, EV).unwrap();
        for o in &mut c.operations {
            o.status = OpStatus::Qualified;
            o.blocker = None;
            o.evidence = Some(json!({}));
        }
        let i = c
            .roles
            .roles
            .iter()
            .position(|r| r.id == "excel-creator")
            .unwrap();
        c.roles.roles[i].local = Some(Local {
            role_key: "agent:excel".into(),
            rules_digest: digest('a'),
            skills: vec![],
        });
        (c, i)
    }

    fn ev(c: &Catalog, i: usize, id: &str, day: &str, outcome: Outcome, reader: &str) -> Evidence {
        let role = &c.roles.roles[i];
        Evidence {
            id: id.into(),
            role: role.id.clone(),
            revision: role.revision(&c.roles.source).unwrap(),
            outcome,
            recorded_at: day.into(),
            owner: "ops".into(),
            environment: "host".into(),
            output_digest: Some(digest('f')),
            reader: super::super::manifest::Reader {
                name: "LibreOffice".into(),
                version: "24.8".into(),
                outcome: reader.into(),
                observed: None,
            },
            references: References::default(),
        }
    }

    fn codes(b: &[Blocker]) -> Vec<&'static str> {
        b.iter().map(|b| b.code).collect()
    }

    #[test]
    fn the_shipped_catalog_qualifies_cowork_and_planning_with_files() {
        let c = parse(ROLES, TF, PH, EV).expect("the shipped catalog parses");
        assert_eq!(c.roles.roles.len(), 21);
        let mut qualified = Vec::new();
        for r in &c.roles.roles {
            let q = qualify(&c, r);
            if q.qualified {
                qualified.push(r.id.as_str());
                assert_eq!(q.evidence.unwrap().outcome, Outcome::Passed);
            } else {
                let blockers = codes(&q.blockers);
                assert!(blockers.contains(&"no_local_template"), "{}", r.id);
                assert_eq!(
                    blockers.contains(&"operation_not_qualified"),
                    r.id != "human-3-coach",
                    "{}",
                    r.id
                );
            }
        }
        qualified.sort_unstable();
        assert_eq!(qualified, ["cowork", "planning-with-files"]);
    }

    #[test]
    fn a_pass_on_the_exact_revision_qualifies() {
        let (mut c, i) = bound();
        assert_eq!(
            codes(&qualify(&c, &c.roles.roles[i]).blockers),
            ["no_evidence"]
        );
        c.evidence = vec![ev(&c, i, "e1", "2026-12-08", Outcome::Passed, "passed")];
        let q = qualify(&c, &c.roles.roles[i]);
        assert!(q.qualified);
        assert_eq!(q.evidence.unwrap().id, "e1");
    }

    #[test]
    fn changed_rules_leave_evidence_on_the_old_revision() {
        let (mut c, i) = bound();
        c.evidence = vec![ev(&c, i, "e1", "2026-12-08", Outcome::Passed, "passed")];
        c.roles.roles[i].local.as_mut().unwrap().rules_digest = digest('b');
        let q = qualify(&c, &c.roles.roles[i]);
        assert!(!q.qualified);
        assert_eq!(codes(&q.blockers), ["evidence_other_revision"]);
        // A changed required skill is a new revision too.
        c.roles.roles[i].local.as_mut().unwrap().rules_digest = digest('a');
        c.roles.roles[i]
            .local
            .as_mut()
            .unwrap()
            .skills
            .push(SkillPin {
                key: "officecli-xlsx".into(),
                digest: digest('c'),
            });
        assert_eq!(
            codes(&qualify(&c, &c.roles.roles[i]).blockers),
            ["evidence_other_revision"]
        );
    }

    #[test]
    fn later_failure_supersedes_and_reader_failure_blocks() {
        let (mut c, i) = bound();
        c.evidence = vec![
            ev(&c, i, "e1", "2026-12-01", Outcome::Passed, "passed"),
            ev(&c, i, "e2", "2026-12-08", Outcome::Failed, "passed"),
        ];
        assert_eq!(
            codes(&qualify(&c, &c.roles.roles[i]).blockers),
            ["evidence_superseded"]
        );
        c.evidence = vec![ev(&c, i, "e2", "2026-12-08", Outcome::Failed, "passed")];
        assert_eq!(
            codes(&qualify(&c, &c.roles.roles[i]).blockers),
            ["evidence_failed"]
        );
        c.evidence = vec![ev(&c, i, "e3", "2026-12-08", Outcome::Passed, "failed")];
        assert_eq!(
            codes(&qualify(&c, &c.roles.roles[i]).blockers),
            ["reader_check_failed"]
        );
        // Same day: the failure decides.
        c.evidence = vec![
            ev(&c, i, "e4", "2026-12-08", Outcome::Passed, "passed"),
            ev(&c, i, "e5", "2026-12-08", Outcome::Failed, "passed"),
        ];
        assert!(!qualify(&c, &c.roles.roles[i]).qualified);
    }

    #[test]
    fn a_dependency_losing_qualification_blocks_the_role() {
        let (mut c, i) = bound();
        c.evidence = vec![ev(&c, i, "e1", "2026-12-08", Outcome::Passed, "passed")];
        let op = c.roles.roles[i].operations[0].clone();
        let o = c.operations.iter_mut().find(|o| o.id == op).unwrap();
        o.status = OpStatus::NotQualified;
        o.blocker = Some("The engine changed.".into());
        let q = qualify(&c, &c.roles.roles[i]);
        assert!(!q.qualified);
        assert!(q.blockers[0].detail.ends_with("The engine changed."));
    }

    fn found(disposition: &'static str) -> Found {
        Found {
            blueprint_id: "b".into(),
            blueprint_name: "Office".into(),
            version_id: "v".into(),
            version_number: 2,
            role_key: "agent:excel".into(),
            disposition,
            existing: None,
            conflicts: vec![],
            route_allowed: true,
            denied_tools: vec![],
        }
    }

    #[test]
    fn installability_names_each_blocker() {
        let (c, i) = bound();
        let r = &c.roles.roles[i];
        let at = |template, skills| install(r, &Destination { template, skills });
        assert_eq!(
            at(Template::Found(found("ready")), vec![]).state,
            "installable"
        );
        assert_eq!(
            at(Template::Found(found("alreadyInstalled")), vec![]).state,
            "installed"
        );
        let mut f = found("blocked");
        f.conflicts = vec!["Ada holds the slug.".into()];
        f.route_allowed = false;
        f.denied_tools = vec!["run_tests".into()];
        let b = at(
            Template::Found(f),
            vec![
                ("mermaid".into(), SkillState::Revoked),
                ("pdf".into(), SkillState::Missing),
                ("ok".into(), SkillState::Active),
            ],
        );
        assert_eq!(b.state, "notInstallable");
        assert_eq!(
            codes(&b.blockers),
            [
                "hire_conflict",
                "route_denied",
                "tool_denied",
                "skill_revoked",
                "skill_missing"
            ]
        );
        assert_eq!(
            codes(&at(Template::NotVisible, vec![]).blockers),
            ["template_not_visible"]
        );
        let changed = at(
            Template::RulesChanged {
                blueprint_name: "Office".into(),
                version_number: 3,
            },
            vec![],
        );
        assert_eq!(codes(&changed.blockers), ["rules_changed"]);
        assert_eq!(at(Template::Unbound, vec![]).template, Value::Null);
    }
}
