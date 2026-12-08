//! Cowork 23f / ADR-0218 addendum: which canonical roles are qualified and installable here.
//!
//! `GET /v1/companies/{company_id}/role-qualifications` (company.read) is a read projection of the
//! reviewed role catalog (`manifest`) against the destination. For each of the canonical roles it
//! reports the role revision, whether that exact revision passed its named workload (release
//! evidence plus every operation it depends on), whether this company can currently install it —
//! the bound blueprint revision visible to the caller, the role-hire preview's verdict, the
//! execution policy's routes and tools, and active required skill revisions — and whether the
//! caller may hire. A role is *available* only when both hold; the totals count each canonical
//! role once. Evidence records are named only to callers of the company they were recorded in.
//! Hiring stays with the signed role-hire preview and `POST …/role-hires`; this writes nothing.
mod evaluate;
mod manifest;

use super::selective_hire;
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{Tx, ensure_company, input, query, scope, uuid_param},
};
use axum::{
    Router,
    extract::{Extension, Path, RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::get,
};
use evaluate::{Destination, Found, SkillState, Template};
use manifest::{Catalog, Evidence, OpStatus, Role};
use serde_json::{Value, json};
use sqlx::Row;

pub(super) fn router() -> Router<App> {
    Router::new().route(
        "/v1/companies/{company_id}/role-qualifications",
        get(handler),
    )
}

/// A visible blueprint revision holding one of the bound role keys, newest first.
struct Candidate {
    version_id: String,
    version_number: i32,
    blueprint_name: String,
    key: String,
    rules_digest: String,
}

async fn candidates(tx: &mut Tx, keys: &[String]) -> Result<Vec<Candidate>, Problem> {
    if keys.is_empty() {
        return Ok(Vec::new());
    }
    let rows = sqlx::query(
        "SELECT v.id::text AS version_id,v.number,b.name,a->>'key' AS key,a->>'instructions' AS instructions
         FROM blueprint_versions v JOIN blueprints b ON b.tenant_id=v.tenant_id AND b.id=v.blueprint_id
         CROSS JOIN LATERAL jsonb_array_elements(v.content->'agents') a
         WHERE a->>'key' = ANY($1)
         ORDER BY v.created_at DESC, v.number DESC, v.id",
    )
    .bind(keys)
    .fetch_all(&mut **tx)
    .await?;
    rows.into_iter()
        .map(|r| {
            let instructions: String = r.try_get("instructions")?;
            Ok(Candidate {
                version_id: r.try_get("version_id")?,
                version_number: r.try_get("number")?,
                blueprint_name: r.try_get("name")?,
                key: r.try_get("key")?,
                rules_digest: aicos_workspace::revision(instructions.as_bytes()),
            })
        })
        .collect()
}

/// The destination facts for one role. Duplicate captures of the same rules resolve to one
/// template: the revision this company already holds, else the newest.
async fn destination(
    tx: &mut Tx,
    company: &str,
    role: &Role,
    all: &[Candidate],
) -> Result<Destination, Problem> {
    let Some(local) = &role.local else {
        return Ok(Destination {
            template: Template::Unbound,
            skills: Vec::new(),
        });
    };
    let with_key: Vec<&Candidate> = all.iter().filter(|c| c.key == local.role_key).collect();
    let matching: Vec<&Candidate> = with_key
        .iter()
        .copied()
        .filter(|c| c.rules_digest == local.rules_digest)
        .collect();
    let template = if matching.is_empty() {
        match with_key.first() {
            None => Template::NotVisible,
            Some(c) => Template::RulesChanged {
                blueprint_name: c.blueprint_name.clone(),
                version_number: c.version_number,
            },
        }
    } else {
        let held: Option<String> = sqlx::query_scalar(
            "SELECT blueprint_version_id::text FROM agents
             WHERE company_id=$1::text::uuid AND blueprint_key=$2 AND status<>'retired'",
        )
        .bind(company)
        .bind(&local.role_key)
        .fetch_optional(&mut **tx)
        .await?
        .flatten();
        let pick = held
            .and_then(|h| {
                matching
                    .iter()
                    .find(|c| c.version_id.eq_ignore_ascii_case(&h))
            })
            .unwrap_or(&matching[0]);
        let src = selective_hire::source(tx, &pick.version_id, &local.role_key).await?;
        let a = selective_hire::assess(tx, company, &pick.version_id, &src, false).await?;
        let r = src.role();
        let tools = selective_hire::split(&r.allowed_tools, &a.policy["allowedTools"]);
        Template::Found(Found {
            blueprint_id: src.blueprint_id.clone(),
            blueprint_name: src.blueprint_name.clone(),
            version_id: pick.version_id.clone(),
            version_number: src.number,
            role_key: local.role_key.clone(),
            disposition: a.disposition(),
            existing: a.existing.clone(),
            conflicts: a.conflicts.iter().map(|c| c.detail.clone()).collect(),
            route_allowed: selective_hire::route_allowed(&r.model_routes, &a.policy),
            denied_tools: tools["denied"]
                .as_array()
                .map(|d| {
                    d.iter()
                        .filter_map(|t| t.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default(),
        })
    };
    let mut skills = Vec::new();
    for pin in &local.skills {
        let state: Option<String> = sqlx::query_scalar(
            "SELECT i.state FROM skill_installations i
             JOIN skill_versions v ON v.tenant_id=i.tenant_id AND v.company_id=i.company_id AND v.id=i.version_id
             WHERE i.company_id=$1::text::uuid AND i.skill_key=$2 AND v.package_digest=$3",
        )
        .bind(company)
        .bind(&pin.key)
        .bind(&pin.digest)
        .fetch_optional(&mut **tx)
        .await?;
        skills.push((
            pin.key.clone(),
            match state.as_deref() {
                Some("active") => SkillState::Active,
                Some(_) => SkillState::Revoked,
                None => SkillState::Missing,
            },
        ));
    }
    Ok(Destination { template, skills })
}

/// An evidence reference, when it is a record of this company the caller can read.
async fn visible(
    tx: &mut Tx,
    company: &str,
    table: &'static str,
    id: &Option<String>,
) -> Result<Option<String>, Problem> {
    let Some(id) = id else { return Ok(None) };
    let sql = match table {
        "tasks" => "SELECT id::text FROM tasks WHERE id=$1::uuid AND company_id=$2::uuid",
        "agent_runs" => "SELECT id::text FROM agent_runs WHERE id=$1::uuid AND company_id=$2::uuid",
        "jobs" => {
            "SELECT id::text FROM artifact_production_jobs WHERE id=$1::uuid AND company_id=$2::uuid"
        }
        _ => {
            "SELECT id::text FROM artifact_production_reader_receipts WHERE id=$1::uuid AND company_id=$2::uuid"
        }
    };
    Ok(sqlx::query_scalar(sql)
        .bind(id)
        .bind(company)
        .fetch_optional(&mut **tx)
        .await?)
}

async fn evidence_body(tx: &mut Tx, company: &str, e: &Evidence) -> Result<Value, Problem> {
    let r = &e.references;
    let task = visible(tx, company, "tasks", &r.task_id).await?;
    let run = visible(tx, company, "agent_runs", &r.run_id).await?;
    let job = visible(tx, company, "jobs", &r.production_job_id).await?;
    let receipt = visible(tx, company, "receipts", &r.reader_receipt_id).await?;
    let recorded = [
        &r.task_id,
        &r.run_id,
        &r.production_job_id,
        &r.reader_receipt_id,
    ]
    .iter()
    .filter(|x| x.is_some())
    .count();
    let shown = [&task, &run, &job, &receipt]
        .iter()
        .filter(|x| x.is_some())
        .count();
    Ok(json!({
        "id": e.id,
        "outcome": e.outcome,
        "recordedAt": e.recorded_at,
        "owner": e.owner,
        "environment": e.environment,
        "outputDigest": e.output_digest,
        "reader": {"name": e.reader.name, "version": e.reader.version,
            "outcome": e.reader.outcome, "observed": e.reader.observed},
        "references": {"taskId": task, "runId": run, "productionJobId": job, "readerReceiptId": receipt},
        "referencesWithheld": recorded > shown,
    }))
}

fn manifest_body(c: &Catalog) -> Value {
    let r = &c.roles;
    json!({
        "id": r.manifest,
        "version": r.version,
        "recordedAt": r.recorded_at,
        "owner": r.owner,
        "baseline": {"product": r.baseline.product, "release": r.baseline.release, "commit": r.baseline.commit},
        "source": {"repository": r.source.repository, "path": r.source.path, "commit": r.source.commit,
            "committedAt": r.source.committed_at, "digest": r.source.digest,
            "manifestVersion": r.source.manifest_version, "count": r.source.count},
        "files": c.files,
    })
}

fn params(raw: &str) -> Result<(), Problem> {
    let fields = query::fields(raw);
    let mut errors = Vec::new();
    input::check_keys(&fields, &[], &mut errors);
    if errors.is_empty() {
        Ok(())
    } else {
        Err(input::invalid(errors))
    }
}

async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        sqlx::query("SET TRANSACTION READ ONLY")
            .execute(&mut *ctx.tx)
            .await?;
        let company = uuid_param("companyId", &company)?;
        params(raw.as_deref().unwrap_or_default())?;
        ensure_company(&mut ctx.tx, &company).await?;
        let catalog = manifest::catalog().map_err(|_| Problem::Internal)?;
        let can = aicos_authz::can(&ctx.role, "blueprint.manage")
            && aicos_authz::can(&ctx.role, "agent.manage");
        let keys: Vec<String> = catalog
            .roles
            .roles
            .iter()
            .filter_map(|r| r.local.as_ref().map(|l| l.role_key.clone()))
            .collect();
        let all = candidates(&mut ctx.tx, &keys).await?;
        let mut roles: Vec<&Role> = catalog.roles.roles.iter().collect();
        roles.sort_by(|a, b| a.sort_order.cmp(&b.sort_order).then(a.id.cmp(&b.id)));
        let (mut qualified, mut available) = (0usize, 0usize);
        let mut items = Vec::with_capacity(roles.len());
        for role in roles {
            let q = evaluate::qualify(catalog, role);
            let dest = destination(&mut ctx.tx, &company, role, &all).await?;
            let inst = evaluate::install(role, &dest);
            let ok = q.qualified && inst.state != "notInstallable";
            qualified += usize::from(q.qualified);
            available += usize::from(ok);
            let evidence = match q.evidence {
                Some(e) => evidence_body(&mut ctx.tx, &company, e).await?,
                None => Value::Null,
            };
            items.push(json!({
                "id": role.id,
                "name": role.name,
                "auditName": role.audit_name,
                "family": role.family,
                "sortOrder": role.sort_order,
                "upstream": {"ruleFile": role.upstream.rule_file, "ruleDigest": role.upstream.rule_digest,
                    "skills": role.upstream.skills, "agentRef": role.upstream.agent_ref},
                "revision": q.revision,
                "local": role.local.as_ref().map(|l| json!({"roleKey": l.role_key, "rulesDigest": l.rules_digest,
                    "skills": l.skills.iter().map(|s| json!({"key": s.key, "digest": s.digest})).collect::<Vec<_>>()})),
                "workload": {"id": role.workload.id, "task": role.workload.task,
                    "criterion": role.workload.criterion, "acceptedOutput": role.workload.accepted_output},
                "operations": role.operations.iter().filter_map(|o| catalog.operation(o)).map(|o| json!({
                    "id": o.id, "label": o.label, "ownerSlice": o.owner_slice,
                    "status": if o.status == OpStatus::Qualified {"qualified"} else {"notQualified"},
                    "blocker": o.blocker})).collect::<Vec<_>>(),
                "qualification": {"state": if q.qualified {"qualified"} else {"notQualified"},
                    "evidence": evidence,
                    "blockers": q.blockers.iter().map(evaluate::Blocker::body).collect::<Vec<_>>()},
                "destination": {"state": inst.state, "template": inst.template,
                    "blockers": inst.blockers.iter().map(evaluate::Blocker::body).collect::<Vec<_>>()},
                "canHire": can && inst.state == "installable",
                "available": ok,
                "invalidators": role.invalidators,
            }));
        }
        let body = json!({
            "companyId": company,
            "manifest": manifest_body(catalog),
            "totals": {"roles": items.len(), "qualified": qualified, "available": available},
            "canHire": can,
            "items": items,
        });
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_query_takes_no_parameters() {
        assert!(params("").is_ok());
        assert!(params("companyId=x").is_err());
        assert!(params("page=2").is_err());
    }
}
