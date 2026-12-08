//! The registered destination editors: what a proposal may change in each, the record's current
//! values and revision, the dependencies reviewed with it, and the checks each ordinary writer
//! runs when a request names a proposal.
use super::*;
use crate::resources::assistant_settings::{AVATARS, suggestions, valid_emoji};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Kind {
    /// The company-shared presentation of one assistant (owners and admins apply).
    Settings,
    /// One person's remembered picker defaults for one assistant and destination (that person).
    Defaults,
}

impl Kind {
    pub(super) fn parse(s: &str) -> Option<Self> {
        match s {
            "assistantSettings" => Some(Self::Settings),
            "pickerDefaults" => Some(Self::Defaults),
            _ => None,
        }
    }
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Settings => "assistantSettings",
            Self::Defaults => "pickerDefaults",
        }
    }
    /// The allowlisted fields a proposal may change. `enabled` (picker eligibility) and the
    /// defaults' `permission` are authority, not presentation: a proposal never carries them.
    pub(super) fn fields(self) -> &'static [&'static str] {
        match self {
            Self::Settings => &["avatar", "emoji", "suggestions"],
            Self::Defaults => &["model", "reasoning"],
        }
    }
}

pub(super) struct Target {
    pub(super) kind: Kind,
    pub(super) agent: String,
    pub(super) project: Option<String>,
    /// Defaults only: whose defaults.
    pub(super) owner: Option<String>,
}

pub(super) struct Current {
    pub(super) revision: i64,
    pub(super) values: Value,
    pub(super) dependencies: Value,
    pub(super) name: String,
    pub(super) status: String,
    pub(super) routes: Vec<String>,
}

const REASONING: [&str; 3] = ["low", "medium", "high"];

fn choice_json(mode: &str, value: Option<String>) -> Value {
    match value {
        Some(v) if mode == "fixed" => json!({"mode":"fixed","value":v}),
        _ => json!({"mode":"lastUsed"}),
    }
}

/// The target record as it is now, or 404 when it is not in this company (or not visible).
pub(super) async fn current(tx: &mut Tx, company: &str, t: &Target) -> Result<Current, Problem> {
    type Row = (
        String,
        String,
        i32,
        Vec<String>,
        i32,
        String,
        Option<String>,
        Vec<String>,
    );
    let (name, status, version, routes, revision, avatar, emoji, suggestions): Row =
        sqlx::query_as(
            "SELECT a.name,a.status,a.version,a.model_routes,coalesce(s.revision,0),
                    coalesce(s.avatar,'initials'),s.emoji,coalesce(s.suggestions,'{}'::text[])
               FROM agents a
               LEFT JOIN assistant_settings s
                 ON s.tenant_id=a.tenant_id AND s.company_id=a.company_id AND s.agent_id=a.id
              WHERE a.id=$1::text::uuid AND a.company_id=$2::text::uuid",
        )
        .bind(&t.agent)
        .bind(company)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::MissingDetail(
            "The assistant was not found in this company.",
        ))?;
    match t.kind {
        Kind::Settings => Ok(Current {
            revision: i64::from(revision),
            values: json!({"avatar":avatar,"emoji":emoji,"suggestions":suggestions}),
            dependencies: json!({"agentVersion":version,"agentStatus":status}),
            name,
            status,
            routes,
        }),
        Kind::Defaults => {
            if let Some(project) = &t.project {
                sqlx::query(
                    "SELECT 1 FROM projects WHERE id=$1::text::uuid AND company_id=$2::text::uuid",
                )
                .bind(project)
                .bind(company)
                .fetch_optional(&mut **tx)
                .await?
                .ok_or(Problem::MissingDetail(
                    "The project was not found in this company.",
                ))?;
            }
            type Stored = (
                i32,
                String,
                Option<String>,
                String,
                Option<String>,
                String,
                Option<String>,
            );
            let row: Option<Stored> = sqlx::query_as(
                "SELECT revision,model_mode,model_value,permission_mode,permission_value,
                        reasoning_mode,reasoning_value
                   FROM assistant_picker_defaults
                  WHERE company_id=$1::text::uuid AND agent_id=$2::text::uuid
                    AND user_id=$3::text::uuid AND project_id IS NOT DISTINCT FROM $4::text::uuid",
            )
            .bind(company)
            .bind(&t.agent)
            .bind(&t.owner)
            .bind(&t.project)
            .fetch_optional(&mut **tx)
            .await?;
            // No row: the same safe defaults the defaults reader shows (ADR-0222).
            let (revision, values) = row.map_or_else(
                || {
                    (
                        0,
                        json!({"model":{"mode":"lastUsed"},
                               "permission":{"mode":"fixed","value":"ask"},
                               "reasoning":{"mode":"lastUsed"}}),
                    )
                },
                |(r, mm, mv, pm, pv, rm, rv)| {
                    (
                        r,
                        json!({"model":choice_json(&mm,mv),"permission":choice_json(&pm,pv),
                               "reasoning":choice_json(&rm,rv)}),
                    )
                },
            );
            let policy = crate::resources::runtime_config::policy(tx, company).await?;
            Ok(Current {
                revision: i64::from(revision),
                values,
                dependencies: json!({"agentVersion":version,"agentStatus":status,
                                     "modelRoutes":routes,"policyVersion":policy["version"]}),
                name,
                status,
                routes,
            })
        }
    }
}

/// One `{mode:"lastUsed"}` or `{mode:"fixed",value}` choice, strict.
fn choice(key: &str, v: Option<&Value>, ok: &dyn Fn(&str) -> bool, errors: &mut Vec<Value>) {
    let path = format!("changes.{key}");
    let Some(c) = v.and_then(Value::as_object) else {
        errors.push(issue(
            &path,
            &format!("Invalid input: expected object, received {}", type_name(v)),
        ));
        return;
    };
    let mut extra = Vec::new();
    input::check_keys(c, &["mode", "value"], &mut extra);
    let good = match (c.get("mode").and_then(Value::as_str), c.get("value")) {
        (Some("lastUsed"), None) => true,
        (Some("fixed"), Some(Value::String(s))) => ok(s),
        _ => false,
    };
    if !extra.is_empty() || !good {
        errors.push(issue(
            &path,
            "a fixed choice with an allowed value, or {\"mode\":\"lastUsed\"}",
        ));
    }
}

/// The proposed values (strict, allowlisted, valid for the destination writer).
pub(super) fn proposed(
    kind: Kind,
    v: Option<&Value>,
    routes: &[String],
    errors: &mut Vec<Value>,
) -> Map<String, Value> {
    let Some(obj) = v.and_then(Value::as_object) else {
        errors.push(issue(
            "changes",
            &format!("Invalid input: expected object, received {}", type_name(v)),
        ));
        return Map::new();
    };
    let fields = kind.fields();
    input::check_keys(obj, fields, errors);
    if obj.is_empty() {
        errors.push(issue("changes", "propose at least one change"));
    }
    for (k, value) in obj {
        match (kind, k.as_str()) {
            (Kind::Settings, "avatar") => {
                input::choice("changes.avatar", Some(value), &AVATARS, errors)
            }
            (Kind::Settings, "emoji") => {
                if !(value.is_null() || value.as_str().is_some_and(valid_emoji)) {
                    errors.push(issue(
                        "changes.emoji",
                        "One emoji (no letters, digits or spaces), or null",
                    ));
                }
            }
            (Kind::Settings, "suggestions") => {
                let mut inner = Vec::new();
                suggestions(Some(value), &mut inner);
                errors.extend(inner.into_iter().map(|mut e| {
                    e["path"] = json!(format!("changes.{}", e["path"].as_str().unwrap_or("")));
                    e
                }));
            }
            (Kind::Defaults, "model") => choice(
                "model",
                Some(value),
                &|r| routes.iter().any(|x| x == r),
                errors,
            ),
            (Kind::Defaults, "reasoning") => choice(
                "reasoning",
                Some(value),
                &|r| REASONING.contains(&r),
                errors,
            ),
            _ => {}
        }
    }
    obj.iter()
        .filter(|(k, _)| fields.contains(&k.as_str()))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

/// `[{field,before,after}]` in allowlist order. A field already holding the proposed value is
/// refused, so every listed change is a real change.
pub(super) fn diff(
    kind: Kind,
    after: &Map<String, Value>,
    current: &Value,
    errors: &mut Vec<Value>,
) -> Vec<Value> {
    let mut out = Vec::new();
    for f in kind.fields() {
        if let Some(a) = after.get(*f) {
            if &current[*f] == a {
                errors.push(issue(
                    &format!("changes.{f}"),
                    "already the current value; propose a different one",
                ));
            }
            out.push(json!({"field":f,"before":current[*f],"after":a}));
        }
    }
    out
}

/// Which dependency keys differ between what was reviewed and now.
pub(super) fn moved(reviewed: &Value, now: &Value) -> Vec<String> {
    reviewed
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(k, v)| now.get(k.as_str()) != Some(v))
        .map(|(k, _)| k.clone())
        .collect()
}

/// A proposal as an apply hook reads it.
struct Named {
    kind: Option<Kind>,
    agent: String,
    project: Option<String>,
    base: i32,
    changes: Vec<Value>,
    dependencies: Value,
}

/// The proposal a writer's request names, locked, pending, unexpired, with that digest.
async fn named(tx: &mut Tx, company: &str, id: &str, digest: &str) -> Result<Named, Problem> {
    type Row = (
        String,
        String,
        Option<String>,
        i32,
        String,
        String,
        String,
        String,
        bool,
    );
    let row: Option<Row> = sqlx::query_as(
        "SELECT target_type,agent_id::text,project_id::text,base_revision,changes::text,
                dependencies::text,digest,status,expires_at<=now()
           FROM assistant_proposals WHERE id=$1::text::uuid AND company_id=$2::text::uuid
          FOR UPDATE",
    )
    .bind(id)
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?;
    let (kind, agent, project, base, changes, deps, stored, status, expired) =
        row.ok_or(Problem::MissingDetail(
            "The proposal was not found in this company, or you cannot apply it.",
        ))?;
    if status != "pending" {
        return Err(Problem::LifecycleConflict(format!(
            "This proposal is already {status}; nothing was saved. Open the record to see what is true now."
        )));
    }
    if expired {
        return Err(Problem::LifecycleConflict(
            "This proposal expired before it was applied; nothing was saved. Refresh it to review it again.".into(),
        ));
    }
    if stored != digest {
        return Err(stale(
            "The proposal digest does not match what was reviewed; nothing was saved. Open the proposal again.",
        ));
    }
    Ok(Named {
        kind: Kind::parse(&kind),
        agent,
        project,
        base,
        changes: parse(&changes)?.as_array().cloned().unwrap_or_default(),
        dependencies: parse(&deps)?,
    })
}

fn mismatch() -> Problem {
    Problem::LifecycleConflict(
        "The request does not write exactly the reviewed change of this proposal; nothing was saved."
            .into(),
    )
}

async fn record(tx: &mut Tx, id: &str, user: &str, revision: &Value) -> Result<(), Problem> {
    let n = sqlx::query(
        "UPDATE assistant_proposals SET status='applied',applied_revision=$2,
                disposed_by=$3::text::uuid,disposed_at=now()
          WHERE id=$1::text::uuid AND status='pending'",
    )
    .bind(id)
    .bind(revision.as_i64().and_then(|r| i32::try_from(r).ok()))
    .bind(user)
    .execute(&mut **tx)
    .await?
    .rows_affected();
    if n == 1 {
        Ok(())
    } else {
        Err(Problem::LifecycleConflict(
            "This proposal was disposed of at the same time; nothing was saved.".into(),
        ))
    }
}

/// Settings writer hook (`PATCH /v1/agents/{id}/assistant-settings`), inside its transaction
/// after the write: when the request names a proposal, the write must be exactly the proposal's
/// change from its base revision, with every reviewed dependency unchanged.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn applied_settings(
    tx: &mut Tx,
    headers: &HeaderMap,
    user: &str,
    company: &str,
    agent: &str,
    revision_before: i32,
    body: &Value,
    revision_after: &Value,
) -> Result<(), Problem> {
    let Some((id, digest)) =
        reviewed_ref(headers, "assistant-proposal", "assistant-proposal-digest")?
    else {
        return Ok(());
    };
    let p = named(tx, company, &id, &digest).await?;
    if p.kind != Some(Kind::Settings) || !p.agent.eq_ignore_ascii_case(agent) {
        return Err(mismatch());
    }
    if p.base != revision_before {
        return Err(stale(format!(
            "These settings are revision {revision_before}; the proposal was reviewed against revision {}. Nothing was saved. Refresh the proposal.",
            p.base
        )));
    }
    let now = current(
        tx,
        company,
        &Target {
            kind: Kind::Settings,
            agent: agent.to_owned(),
            project: None,
            owner: None,
        },
    )
    .await?;
    let gone = moved(&p.dependencies, &now.dependencies);
    if !gone.is_empty() {
        return Err(stale(format!(
            "What the proposal depends on changed ({}). Nothing was saved. Refresh the proposal.",
            gone.join(", ")
        )));
    }
    let written = body.as_object().ok_or(Problem::Internal)?;
    if written.len() != p.changes.len()
        || !p
            .changes
            .iter()
            .all(|c| c["field"].as_str().and_then(|f| written.get(f)) == Some(&c["after"]))
    {
        return Err(mismatch());
    }
    record(tx, &id, user, revision_after).await
}

/// Picker-defaults writer hook (`PUT /v1/companies/{id}/assistant-defaults`), inside its
/// transaction after the write: every changed choice must be the proposal's, every other
/// choice must be the one stored before, from the proposal's base revision.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn applied_defaults(
    tx: &mut Tx,
    headers: &HeaderMap,
    user: &str,
    company: &str,
    agent: &str,
    project: Option<&str>,
    before: &Value,
    body: &Value,
    after: &Value,
) -> Result<(), Problem> {
    let Some((id, digest)) =
        reviewed_ref(headers, "assistant-proposal", "assistant-proposal-digest")?
    else {
        return Ok(());
    };
    let p = named(tx, company, &id, &digest).await?;
    if p.kind != Some(Kind::Defaults)
        || !p.agent.eq_ignore_ascii_case(agent)
        || p.project.as_deref() != project
    {
        return Err(mismatch());
    }
    if before["revision"].as_i64() != Some(i64::from(p.base)) {
        return Err(stale(format!(
            "Your defaults are revision {}; the proposal was reviewed against revision {}. Nothing was saved. Refresh the proposal.",
            before["revision"], p.base
        )));
    }
    let now = current(
        tx,
        company,
        &Target {
            kind: Kind::Defaults,
            agent: agent.to_owned(),
            project: project.map(str::to_owned),
            owner: Some(user.to_owned()),
        },
    )
    .await?;
    let gone = moved(&p.dependencies, &now.dependencies);
    if !gone.is_empty() {
        return Err(stale(format!(
            "What the proposal depends on changed ({}). Nothing was saved. Refresh the proposal.",
            gone.join(", ")
        )));
    }
    for f in ["model", "permission", "reasoning"] {
        let expected = p
            .changes
            .iter()
            .find(|c| c["field"] == f)
            .map_or(&before[f], |c| &c["after"]);
        if &body[f] != expected {
            return Err(mismatch());
        }
    }
    record(tx, &id, user, &after["revision"]).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proposals_carry_only_allowlisted_valid_values() {
        let routes = vec!["ollama:qwen3:4b".to_owned()];
        let mut errors = vec![];
        let ok = proposed(
            Kind::Settings,
            Some(&json!({"avatar":"spark","emoji":null,"suggestions":["Plan it"]})),
            &routes,
            &mut errors,
        );
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(ok.len(), 3);
        for (kind, bad) in [
            (Kind::Settings, json!({})),
            (Kind::Settings, json!({"enabled":true})),
            (Kind::Settings, json!({"avatar":"photo"})),
            (Kind::Settings, json!({"emoji":"A"})),
            (Kind::Settings, json!({"suggestions":[" x"]})),
            (
                Kind::Defaults,
                json!({"permission":{"mode":"fixed","value":"autoReadOnly"}}),
            ),
            (
                Kind::Defaults,
                json!({"model":{"mode":"fixed","value":"openai:gpt-4"}}),
            ),
            (
                Kind::Defaults,
                json!({"model":{"mode":"lastUsed","value":"ollama:qwen3:4b"}}),
            ),
            (
                Kind::Defaults,
                json!({"reasoning":{"mode":"fixed","value":"max"}}),
            ),
            (Kind::Defaults, json!("model")),
        ] {
            let mut errors = vec![];
            proposed(kind, Some(&bad), &routes, &mut errors);
            assert!(!errors.is_empty(), "{bad}");
        }
        let mut errors = vec![];
        proposed(
            Kind::Defaults,
            Some(&json!({"model":{"mode":"fixed","value":"ollama:qwen3:4b"},
                         "reasoning":{"mode":"lastUsed"}})),
            &routes,
            &mut errors,
        );
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[test]
    fn a_diff_lists_real_changes_in_field_order() {
        let current = json!({"avatar":"initials","emoji":null,"suggestions":[]});
        let after: Map<String, Value> = json!({"suggestions":["A"],"avatar":"chip"})
            .as_object()
            .unwrap()
            .clone();
        let mut errors = vec![];
        let d = diff(Kind::Settings, &after, &current, &mut errors);
        assert!(errors.is_empty());
        assert_eq!(d[0]["field"], "avatar");
        assert_eq!(d[0]["before"], "initials");
        assert_eq!(d[1]["field"], "suggestions");
        let same: Map<String, Value> = json!({"avatar":"initials"}).as_object().unwrap().clone();
        diff(Kind::Settings, &same, &current, &mut errors);
        assert_eq!(errors.len(), 1);
    }

    #[test]
    fn moved_dependencies_are_named() {
        let a = json!({"agentVersion":1,"agentStatus":"active"});
        assert!(moved(&a, &a).is_empty());
        assert_eq!(
            moved(&a, &json!({"agentVersion":2,"agentStatus":"active"})),
            vec!["agentVersion"]
        );
    }
}
