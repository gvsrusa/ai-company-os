//! Cowork 05 / ADR-0218: preview and hire one role of a blueprint version.
//!
//! `GET /v1/companies/{company_id}/role-hire-preview?versionId=&roleKey=` (company.read) shows
//! what hiring exactly one `BlueprintAgent` into the destination would do: its instructions and
//! digest, how its department/manager relationships resolve (an existing destination record or
//! omitted), its requested and policy-effective tools and routes, and what blocks it. A ready
//! preview carries a basis signed for the caller, tenant, destination, version and role key.
//!
//! `POST /v1/companies/{company_id}/role-hires` (blueprint.manage and agent.manage) takes that
//! basis, recomputes the assessment under the company's blueprint lock (the lock a full apply
//! takes), and creates one employee and one immutable `role_hires` receipt atomically. The same
//! lineage returns the existing employee; another revision on the key, a retired lineage or an
//! unrelated employee with the slug is a conflict. Nothing else is written: no department,
//! sibling, connection, credential, approval rule, policy or budget.
mod hire;
mod preview;

use super::{
    Tx,
    content::{self, Content},
    parse,
};
use crate::{App, http::Problem, resources::runtime_config};
use aicos_js_json::stringify::canonical;
use axum::{
    Router,
    http::StatusCode,
    routing::{get, post},
};
use serde_json::{Value, json};
use sqlx::Row;

pub(super) fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/role-hire-preview",
            get(preview::handler),
        )
        .route("/v1/companies/{company_id}/role-hires", post(hire::handler))
}

/// The lock a full blueprint apply takes for the company (plan::build): hires and applies of the
/// same company run one at a time, so a role key or slug cannot be taken twice.
async fn lock(tx: &mut Tx, company: &str) -> Result<(), Problem> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("blueprint-apply:{company}"))
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// An immutable source version visible to the caller (tenant RLS), with the one role asked for.
pub(super) struct Source {
    pub(super) blueprint_id: String,
    pub(super) blueprint_name: String,
    pub(super) number: i32,
    digest: String,
    content: Content,
    index: usize,
}
impl Source {
    pub(super) fn role(&self) -> &content::Agent {
        &self.content.agents[self.index]
    }
}

pub(super) async fn source(tx: &mut Tx, version: &str, key: &str) -> Result<Source, Problem> {
    let row = sqlx::query(
        "SELECT v.blueprint_id::text AS blueprint_id,b.name,v.number,v.digest,v.content::text AS content
         FROM blueprint_versions v JOIN blueprints b ON b.tenant_id=v.tenant_id AND b.id=v.blueprint_id
         WHERE v.id=$1::text::uuid",
    )
    .bind(version)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::MissingDetail(
        "The blueprint version was not found.",
    ))?;
    let content = Content::parse(row.try_get("content")?)?;
    let index = content
        .agents
        .iter()
        .position(|a| a.key == key)
        .ok_or(Problem::MissingDetail(
            "This blueprint version has no role with that key.",
        ))?;
    Ok(Source {
        blueprint_id: row.try_get("blueprint_id")?,
        blueprint_name: row.try_get("name")?,
        number: row.try_get("number")?,
        digest: row.try_get("digest")?,
        content,
        index,
    })
}

#[derive(Debug, Clone, PartialEq)]
struct Dependency {
    kind: &'static str,
    key: String,
    source_name: String,
    /// (id, name, matched by)
    target: Option<(String, String, &'static str)>,
}
impl Dependency {
    fn body(&self) -> Value {
        let detail = match (&self.target, self.kind) {
            (Some((_, name, "slug")), _) => format!(
                "Resolves to the existing department {name}, which has the same slug in this company."
            ),
            (Some((_, name, _)), "department") => format!(
                "Resolves to the department {name}, created here from the same template key."
            ),
            (Some((_, name, _)), _) => {
                format!("Reports to {name}, hired here from the same template key.")
            }
            (None, "department") => format!(
                "This company has no department matching {}. The employee is hired without a department; nothing is created for it.",
                self.source_name
            ),
            (None, _) => format!(
                "This company has no active employee hired from the manager role {}. The employee is hired without a manager.",
                self.source_name
            ),
        };
        json!({"kind":self.kind,"key":self.key,"sourceName":self.source_name,
            "state":if self.target.is_some() {"resolved"} else {"omitted"},
            "target":self.target.as_ref().map(|(id,name,by)|json!({"id":id,"name":name,"matchedBy":by})),
            "detail":detail})
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Conflict {
    code: &'static str,
    agent: String,
    pub(super) detail: String,
}

/// The employee holding a role key: id, version, version number, status, name.
type Held = (String, Option<String>, Option<i32>, String, String);

/// What is true now in the destination for one role.
pub(super) struct Assessment {
    pub(super) policy: Value,
    policy_version: i64,
    dependencies: Vec<Dependency>,
    /// The employee holding this exact lineage (same version and key), not retired.
    pub(super) existing: Option<String>,
    pub(super) conflicts: Vec<Conflict>,
}
impl Assessment {
    fn id(&self, kind: &str) -> Option<&str> {
        self.dependencies
            .iter()
            .find(|d| d.kind == kind)
            .and_then(|d| d.target.as_ref())
            .map(|(id, _, _)| id.as_str())
    }
    fn omitted(&self) -> Vec<&'static str> {
        self.dependencies
            .iter()
            .filter(|d| d.target.is_none())
            .map(|d| d.kind)
            .collect()
    }
    pub(super) fn disposition(&self) -> &'static str {
        if self.existing.is_some() {
            "alreadyInstalled"
        } else if self.conflicts.is_empty() {
            "ready"
        } else {
            "blocked"
        }
    }
    /// The destination revisions the hire depends on (the signed basis without its token).
    fn basis(&self, version: &str, key: &str, digest: &str) -> Value {
        json!({"versionId":version,"roleKey":key,"sourceDigest":digest,"policyVersion":self.policy_version,
            "departmentId":self.id("department"),"managerId":self.id("manager")})
    }
}

/// `lock`: read the related rows FOR SHARE (the hire), so they cannot change before commit.
pub(super) async fn assess(
    tx: &mut Tx,
    company: &str,
    version: &str,
    src: &Source,
    lock: bool,
) -> Result<Assessment, Problem> {
    let role = src.role();
    macro_rules! shared {
        ($query:literal) => {
            shared!($query, " FOR SHARE")
        };
        ($query:literal, $lock:literal) => {
            if lock { concat!($query, $lock) } else { $query }
        };
    }
    let policy = runtime_config::policy(tx, company).await?;
    let policy_version = policy["version"].as_i64().ok_or(Problem::Internal)?;
    let mut dependencies = Vec::new();
    if let Some(key) = &role.department_key {
        let declared = src.content.departments.iter().find(|d| &d.key == key);
        let slug = declared.map(|d| d.slug.as_str()).unwrap_or("");
        let row = sqlx::query(shared!(
            "SELECT id::text,name,(blueprint_key IS NOT DISTINCT FROM $2) AS by_key FROM departments
             WHERE company_id=$1::text::uuid AND (blueprint_key=$2 OR slug=$3)
             ORDER BY (blueprint_key IS NOT DISTINCT FROM $2) DESC LIMIT 1"
        ))
        .bind(company)
        .bind(key)
        .bind(slug)
        .fetch_optional(&mut **tx)
        .await?;
        let target = match row {
            Some(r) => Some((
                r.try_get("id")?,
                r.try_get("name")?,
                if r.try_get("by_key")? {
                    "templateKey"
                } else {
                    "slug"
                },
            )),
            None => None,
        };
        dependencies.push(Dependency {
            kind: "department",
            key: key.clone(),
            source_name: declared.map_or_else(|| key.clone(), |d| d.name.clone()),
            target,
        });
    }
    if let Some(key) = &role.reports_to_key {
        let declared = src.content.agents.iter().find(|a| &a.key == key);
        let row: Option<(String, String)> = sqlx::query_as(shared!(
            "SELECT id::text,name FROM agents WHERE company_id=$1::text::uuid AND blueprint_key=$2 AND status<>'retired'"
        ))
        .bind(company)
        .bind(key)
        .fetch_optional(&mut **tx)
        .await?;
        dependencies.push(Dependency {
            kind: "manager",
            key: key.clone(),
            source_name: declared.map_or_else(|| key.clone(), |a| a.name.clone()),
            target: row.map(|(id, name)| (id, name, "templateKey")),
        });
    }
    let mut conflicts = Vec::new();
    let mut existing = None;
    let held: Option<Held> = sqlx::query_as(shared!(
        "SELECT a.id::text,a.blueprint_version_id::text,v.number,a.status,a.name FROM agents a
         LEFT JOIN blueprint_versions v ON v.tenant_id=a.tenant_id AND v.id=a.blueprint_version_id
         WHERE a.company_id=$1::text::uuid AND a.blueprint_key=$2",
        " FOR SHARE OF a"
    ))
    .bind(company)
    .bind(&role.key)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some((id, held_version, number, status, name)) = held {
        if held_version
            .as_deref()
            .is_some_and(|v| v.eq_ignore_ascii_case(version))
        {
            if status == "retired" {
                conflicts.push(Conflict { code: "retired", agent: id.clone(), detail: format!(
                    "{name} was hired here from this role and is retired; a retired employee is not reused. Hire a custom role instead.") });
            } else {
                existing = Some(id.clone());
            }
        } else {
            let revision =
                number.map_or_else(|| "another revision".into(), |n| format!("revision {n}"));
            conflicts.push(Conflict { code: "key_other_revision", agent: id.clone(), detail: format!(
                "{name} already holds this role, hired from {revision} of the template. A company holds each template role once; edit {name} instead.") });
        }
        // The exact lineage is the employee itself; only a blocked key also reports its slug.
        if existing.is_none()
            && let Some(other) = slug_holder(tx, company, &role.slug, lock).await?
            && other.0 != id
        {
            conflicts.push(slug_conflict(other, &role.slug));
        }
    } else if let Some(other) = slug_holder(tx, company, &role.slug, lock).await? {
        conflicts.push(slug_conflict(other, &role.slug));
    }
    Ok(Assessment {
        policy,
        policy_version,
        dependencies,
        existing,
        conflicts,
    })
}

async fn slug_holder(
    tx: &mut Tx,
    company: &str,
    slug: &str,
    lock: bool,
) -> Result<Option<(String, String)>, Problem> {
    const SQL: &str =
        "SELECT id::text,name FROM agents WHERE company_id=$1::text::uuid AND slug=$2";
    Ok(sqlx::query_as(if lock {
        concat!(
            "SELECT id::text,name FROM agents WHERE company_id=$1::text::uuid AND slug=$2",
            " FOR SHARE"
        )
    } else {
        SQL
    })
    .bind(company)
    .bind(slug)
    .fetch_optional(&mut **tx)
    .await?)
}

fn slug_conflict((agent, name): (String, String), slug: &str) -> Conflict {
    Conflict {
        code: "slug_taken",
        agent,
        detail: format!(
            "{name} already uses the slug \"{slug}\" in this company and was not hired from this role. Rename {name}, or create a custom role."
        ),
    }
}

/// Requested names split into those the destination policy permits and those it refuses.
pub(super) fn split(requested: &[String], permitted: &Value) -> Value {
    let allowed = |s: &String| {
        permitted
            .as_array()
            .is_some_and(|p| p.iter().any(|v| v.as_str() == Some(s)))
    };
    json!({"requested":requested,
        "effective":requested.iter().filter(|s|allowed(s)).collect::<Vec<_>>(),
        "denied":requested.iter().filter(|s|!allowed(s)).collect::<Vec<_>>()})
}

/// Whether the policy lets the role plan: ordered routing needs the first route allowed.
pub(super) fn route_allowed(routes: &[String], policy: &Value) -> bool {
    let permitted = |r: &String| {
        policy["allowedModelRoutes"]
            .as_array()
            .is_some_and(|p| p.iter().any(|v| v.as_str() == Some(r)))
    };
    if policy["routing"] == "ordered" {
        routes.first().is_some_and(permitted)
    } else {
        routes.iter().any(permitted)
    }
}

/// The scope a basis is signed for.
struct Binding<'a> {
    tenant: &'a str,
    user: &'a str,
    company: &'a str,
    version: &'a str,
    key: &'a str,
}
impl Binding<'_> {
    fn scope(&self) -> String {
        format!(
            "role-hire-basis:v1\n{}\n{}\n{}\n{}\n{}",
            self.tenant.to_ascii_lowercase(),
            self.user.to_ascii_lowercase(),
            self.company.to_ascii_lowercase(),
            self.version.to_ascii_lowercase(),
            self.key
        )
    }
    fn sign(&self, app: &App, basis: &Value) -> Value {
        let mut signed = basis.clone();
        signed["token"] = json!(app.cursors.seal(&self.scope(), &canonical(basis)));
        signed
    }
    /// The reviewed fields of a submitted basis, once its signature holds for this caller and
    /// selection: one issued to someone else, for another company, version or role, or edited,
    /// is refused before anything is read or written.
    fn verify(&self, app: &App, submitted: &Value) -> Result<Value, Problem> {
        let mut fields = submitted.clone();
        let token = fields
            .as_object_mut()
            .and_then(|o| o.remove("token"))
            .and_then(|t| t.as_str().map(str::to_owned))
            .ok_or(Problem::Internal)?;
        match app.cursors.open(&self.scope(), &token) {
            Some(payload) if payload == canonical(&fields) => Ok(fields),
            _ => Err(stale(
                "The preview you reviewed was not issued to you for this company and role. Nothing was hired. Preview the role again, then hire it.".into(),
            )),
        }
    }
}

/// What differs between the reviewed and the current basis, in words, in a fixed order.
fn changed(reviewed: &Value, current: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if reviewed["sourceDigest"] != current["sourceDigest"] {
        out.push("the template revision's digest differs".into());
    }
    if reviewed["policyVersion"] != current["policyVersion"] {
        out.push(format!(
            "the execution policy changed (version {} is now {})",
            reviewed["policyVersion"], current["policyVersion"]
        ));
    }
    for (key, what) in [
        ("departmentId", "the department it joins"),
        ("managerId", "the manager it reports to"),
    ] {
        if reviewed[key] != current[key] {
            out.push(format!("{what} changed"));
        }
    }
    out
}

fn stale(detail: String) -> Problem {
    Problem::Refused(
        StatusCode::PRECONDITION_FAILED,
        "precondition_failed",
        detail,
    )
}

fn digest(value: &Value) -> String {
    aicos_workspace::revision(canonical(value).as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy(routing: &str) -> Value {
        json!({"version":3,"routing":routing,"allowedTools":["task_details"],
            "allowedModelRoutes":["ollama:qwen3:4b","test:scripted"]})
    }

    #[test]
    fn capabilities_split_by_policy() {
        let tools = vec!["task_details".to_string(), "run_tests".to_string()];
        assert_eq!(
            split(&tools, &policy("ordered")["allowedTools"]),
            json!({"requested":["task_details","run_tests"],"effective":["task_details"],"denied":["run_tests"]})
        );
    }

    #[test]
    fn ordered_routing_needs_the_first_route() {
        let routes = vec!["openai:gpt".to_string(), "test:scripted".to_string()];
        assert!(!route_allowed(&routes, &policy("ordered")));
        assert!(route_allowed(&routes, &policy("observed")));
        assert!(route_allowed(&routes[1..], &policy("ordered")));
        assert!(!route_allowed(&[], &policy("observed")));
    }

    #[test]
    fn changes_are_named_in_a_fixed_order() {
        let a = json!({"sourceDigest":"sha256:a","policyVersion":0,"departmentId":null,"managerId":"m"});
        assert!(changed(&a, &a).is_empty());
        let mut b = a.clone();
        b["policyVersion"] = json!(1);
        b["managerId"] = Value::Null;
        assert_eq!(
            changed(&a, &b),
            vec![
                "the execution policy changed (version 0 is now 1)",
                "the manager it reports to changed"
            ]
        );
        let (status, code, _) = stale("x".into()).description();
        assert_eq!(
            (status, code),
            (StatusCode::PRECONDITION_FAILED, "precondition_failed")
        );
    }

    #[test]
    fn the_basis_digest_ignores_key_order() {
        let a = json!({"x":1,"y":[1,2]});
        let b = json!({"y":[1,2],"x":1});
        assert_eq!(digest(&a), digest(&b));
        assert!(digest(&a).starts_with("sha256:"));
    }

    #[test]
    fn the_binding_scope_names_every_part() {
        let b = Binding {
            tenant: "T",
            user: "U",
            company: "C",
            version: "V",
            key: "agent:x",
        };
        assert_eq!(b.scope(), "role-hire-basis:v1\nt\nu\nc\nv\nagent:x");
    }

    #[test]
    fn dependency_bodies_say_what_happens() {
        let omitted = Dependency {
            kind: "manager",
            key: "agent:lead".into(),
            source_name: "Lead".into(),
            target: None,
        };
        let body = omitted.body();
        assert_eq!(body["state"], "omitted");
        assert_eq!(body["target"], Value::Null);
        let resolved = Dependency {
            kind: "department",
            key: "department:eng".into(),
            source_name: "Engineering".into(),
            target: Some(("id".into(), "Eng".into(), "slug")),
        };
        assert_eq!(resolved.body()["target"]["matchedBy"], "slug");
        assert_eq!(resolved.body()["state"], "resolved");
    }
}
