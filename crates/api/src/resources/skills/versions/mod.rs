//! ADR-0223 (Cowork 06): install, activate and revoke one versioned skill.
//!
//! Versions are immutable package bytes with a package digest. Any member who directs work may
//! import a private draft; a company owner/admin (`agent.manage`) pins one reviewed digest for
//! company use as the next installation revision, assigns the skill to employees, and revokes it.
//! A run is given the installed version of each skill assigned to its employee unless the skill
//! is excluded for its task or the run lacks a tool the skill requires: installing instructions
//! confers no tool, connector or executable permission. What a run was given is an immutable
//! receipt; revocation or exclusion afterwards fences the run's next effect (migration 0204).
/// ISO-8601 UTC text of a timestamp column, as a static SQL fragment.
macro_rules! iso {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}
mod assign;
mod builtin;
mod catalog;
mod install;
pub(crate) mod manifest;
mod resolve;

pub(crate) use resolve::{agent_tools, record_run};
// Cowork 06b (`skills::intake`) reuses the install flow.
pub(in crate::resources::skills) use install::{
    current_revision, existing, pin, revoked, version_taken,
};
#[allow(unused_imports)] // the integrator's entry point for planning (ADR-0223 §5)
pub(crate) use resolve::resolve;

use super::super::{TenantScope, Tx, ensure_company, input, scope, uuid_param, valid_dto_uuid};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::issue,
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use serde_json::{Map, Value, json};

pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/companies/{company_id}/skills", get(catalog::list))
        .route(
            "/v1/companies/{company_id}/skills/{key}",
            get(catalog::detail),
        )
        .route(
            "/v1/companies/{company_id}/skill-previews",
            post(install::preview),
        )
        .route(
            "/v1/companies/{company_id}/skill-installations",
            post(install::install),
        )
        .route(
            "/v1/companies/{company_id}/skills/{key}/approvals",
            post(install::approve),
        )
        .route(
            "/v1/companies/{company_id}/skills/{key}/revocations",
            post(install::revoke),
        )
        .route("/v1/agents/{agent_id}/skills/{key}", put(assign::assign))
        .route(
            "/v1/agents/{agent_id}/skill-activation",
            get(resolve::activation),
        )
        .route(
            "/v1/tasks/{task_id}/skill-exclusions/{key}",
            put(assign::exclude).delete(assign::include),
        )
        .route("/v1/runs/{run_id}/skills", get(resolve::receipts))
}

pub(super) fn manager(role: &str) -> bool {
    matches!(role, "owner" | "admin")
}

/// A skill key path parameter.
pub(super) fn key_param(key: &str) -> Result<String, Problem> {
    if manifest::valid_key(key) {
        Ok(key.to_owned())
    } else {
        Err(Problem::ValidationDetail(
            "key must be a skill key".into(),
            json!([{"path":"key","message":"must be 2-63 chars: lowercase letters, digits, hyphen; starting with a letter"}]),
        ))
    }
}

pub(super) fn parse(raw: &str) -> Result<Value, Problem> {
    serde_json::from_str(raw).map_err(|_| Problem::Internal)
}

/// One version's summary (no package bytes) and its package, as one static SQL prefix.
macro_rules! version_sql {
    () => { concat!(
    "SELECT json_build_object(
      'id',v.id,'companyId',v.company_id,'key',v.skill_key,'version',v.version,'name',v.name,
      'source',v.source,'publisher',json_build_object('kind',v.publisher_kind,'name',v.publisher_name),
      'description',v.package->'manifest'->>'description',
      'packageDigest',v.package_digest,'requiredTools',v.required_tools,
      'createdBy',json_build_object('id',v.created_by,'you',v.created_by=auth.current_user_id()),
      'createdAt',",
    iso!("v.created_at"),
    ",
      'approval',(SELECT json_build_object('installationRevision',a.installation_revision,
          'approvedBy',json_build_object('id',a.approved_by,'you',a.approved_by=auth.current_user_id()),
          'approvedAt',",
    iso!("a.created_at"),
    ") FROM skill_approvals a WHERE a.tenant_id=v.tenant_id AND a.version_id=v.id
          ORDER BY a.installation_revision LIMIT 1),
      'revocation',(SELECT json_build_object('installationRevision',r.installation_revision,'reason',r.reason,
          'revokedBy',json_build_object('id',r.revoked_by,'you',r.revoked_by=auth.current_user_id()),
          'revokedAt',",
    iso!("r.created_at"),
    ") FROM skill_revocations r WHERE r.tenant_id=v.tenant_id AND r.version_id=v.id),
      'status',CASE
        WHEN EXISTS (SELECT 1 FROM skill_revocations r WHERE r.tenant_id=v.tenant_id AND r.version_id=v.id) THEN 'revoked'
        WHEN EXISTS (SELECT 1 FROM skill_approvals a WHERE a.tenant_id=v.tenant_id AND a.version_id=v.id) THEN 'approved'
        ELSE 'draft' END
    )::text, v.package::text
    FROM skill_versions v"
    ) };
}

/// One version by id.
pub(super) const BY_ID: &str = concat!(version_sql!(), " WHERE v.id=$1::text::uuid");
/// The company's unapproved drafts the caller may see.
pub(super) const DRAFTS: &str = concat!(
    version_sql!(),
    " WHERE v.company_id=$1::text::uuid AND NOT EXISTS (SELECT 1 FROM skill_approvals a
        WHERE a.tenant_id=v.tenant_id AND a.version_id=v.id)"
);

/// Versions selected by `sql` (`BY_ID` or `DRAFTS`) for `arg`, newest version first.
pub(super) async fn versions(
    tx: &mut Tx,
    sql: &'static str,
    arg: &str,
    full: bool,
) -> Result<Vec<Value>, Problem> {
    let rows: Vec<(String, String)> = sqlx::query_as(sql).bind(arg).fetch_all(&mut **tx).await?;
    let mut out = Vec::new();
    for (j, pkg) in rows {
        let mut v = parse(&j)?;
        if full {
            let pkg = parse(&pkg)?;
            v["manifest"] = pkg["manifest"].clone();
            v["files"] = pkg["files"].clone();
        }
        out.push(v);
    }
    out.sort_by(|a, b| {
        manifest::version_order(
            b["version"].as_str().unwrap_or(""),
            a["version"].as_str().unwrap_or(""),
        )
    });
    Ok(out)
}

/// One version, as the caller may see it.
pub(super) async fn version(tx: &mut Tx, id: &str, full: bool) -> Result<Value, Problem> {
    versions(tx, BY_ID, id, full)
        .await?
        .into_iter()
        .next()
        .ok_or(Problem::Missing)
}

/// The company's installation of `key`, with its current version's summary.
pub(super) async fn installation(
    tx: &mut Tx,
    company: &str,
    key: &str,
) -> Result<Option<Value>, Problem> {
    let raw: Option<String> = sqlx::query_scalar(concat!(
        "SELECT json_build_object('key',i.skill_key,'state',i.state,'revision',i.revision,
           'versionId',i.version_id,
           'updatedBy',json_build_object('id',i.updated_by,'you',i.updated_by=auth.current_user_id()),
           'updatedAt',",
        iso!("i.updated_at"),
        ",'assignedCount',(SELECT count(*)::int FROM skill_assignments s
              WHERE s.tenant_id=i.tenant_id AND s.company_id=i.company_id AND s.skill_key=i.skill_key
                AND s.state='assigned'))::text
         FROM skill_installations i WHERE i.company_id=$1::text::uuid AND i.skill_key=$2"
    ))
    .bind(company)
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(raw) = raw else { return Ok(None) };
    let mut i = parse(&raw)?;
    let id = i["versionId"].as_str().unwrap_or("").to_owned();
    i["version"] = version(tx, &id, false).await?;
    Ok(Some(i))
}

/// The installation's current version id, state and revision. Writers of one key hold
/// `lock_key`, so a plain read is current for them.
pub(super) async fn installed(
    tx: &mut Tx,
    company: &str,
    key: &str,
) -> Result<Option<(String, String, i32)>, Problem> {
    Ok(sqlx::query_as(
        "SELECT version_id::text,state,revision FROM skill_installations
          WHERE company_id=$1::text::uuid AND skill_key=$2",
    )
    .bind(company)
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?)
}

/// Serializes installs, approvals and revocations of one skill key in one company.
pub(super) async fn lock_key(tx: &mut Tx, company: &str, key: &str) -> Result<(), Problem> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('skill:' || $1 || ':' || $2, 0))")
        .bind(company)
        .bind(key)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Taken exclusively by a revocation or exclusion; every run effect takes it shared
/// (`skill_activation_fence`), so an effect either precedes the change or observes it.
pub(super) async fn lock_activation(tx: &mut Tx, tenant: &str) -> Result<(), Problem> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('skill_activation:' || $1, 0))")
        .bind(tenant)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub(super) fn stale(detail: String) -> Problem {
    Problem::Refused(
        StatusCode::PRECONDITION_FAILED,
        "precondition_failed",
        detail,
    )
}

/// A required non-negative integer field.
pub(super) fn revision(obj: &Map<String, Value>, key: &str, errors: &mut Vec<Value>) -> i64 {
    input::integer_at_least(
        obj.get(key),
        key,
        0,
        "Too small: expected number to be >=0",
        errors,
    )
    .unwrap_or(0)
}

pub(super) fn digest_field(obj: &Map<String, Value>, errors: &mut Vec<Value>) -> String {
    match obj.get("packageDigest").and_then(Value::as_str) {
        Some(d) if input::content_digest(d) => d.to_owned(),
        _ => {
            errors.push(issue("packageDigest", "must be sha256:<64 lowercase hex>"));
            String::new()
        }
    }
}

pub(super) fn idempotency_key(headers: &axum::http::HeaderMap) -> Result<(), Problem> {
    let key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if (8..=128).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    {
        Ok(())
    } else {
        Err(Problem::InvalidInput(
            "Idempotency-Key is required: 8-128 characters of [A-Za-z0-9._:-].",
            json!([{"path":"Idempotency-Key","message":"required"}]),
        ))
    }
}

/// The company an employee belongs to (404 when not visible).
pub(super) async fn agent_company(
    tx: &mut Tx,
    agent: &str,
) -> Result<(String, String, String), Problem> {
    sqlx::query_as("SELECT company_id::text,name,status FROM agents WHERE id=$1::text::uuid")
        .bind(agent)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_params_are_skill_keys() {
        assert!(key_param("criteria-check").is_ok());
        for bad in ["", "A", "-x", "x", "has space", "UPPER"] {
            assert!(key_param(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_idempotency_key_is_required() {
        let mut h = axum::http::HeaderMap::new();
        assert!(idempotency_key(&h).is_err());
        h.insert("idempotency-key", "skill-0001-abc".parse().unwrap());
        assert!(idempotency_key(&h).is_ok());
    }
}
