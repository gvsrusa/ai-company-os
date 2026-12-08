//! Who uses a skill (`GET CO/skills/{key}/used-by`) and one exact file of one version
//! (`GET CO/skill-versions/{version_id}/files?path=`). Both read under the caller's own row
//! security: a draft they may not see, or another company's runs, are never counted or named.
use super::*;
use crate::resources::{ensure_company, query};
use axum::extract::RawQuery;

const RUNS_MAX: i64 = 50;

/// `SkillUsedBy`.
pub(super) async fn used_by(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, key)): Path<(String, String)>,
    headers: axum::http::HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let company = uuid_param("companyId", &company)?;
        let key = versions::key_param(&key)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let visible: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM skill_versions WHERE company_id=$1::text::uuid AND skill_key=$2",
        )
        .bind(&company)
        .bind(&key)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if visible == 0 {
            return Err(Problem::Missing);
        }
        let installation: Option<String> = sqlx::query_scalar(
            "SELECT json_build_object('versionId',i.version_id,'version',v.version,
               'packageDigest',v.package_digest,'revision',i.revision,'state',i.state)::text
             FROM skill_installations i JOIN skill_versions v ON v.tenant_id=i.tenant_id AND v.id=i.version_id
            WHERE i.company_id=$1::text::uuid AND i.skill_key=$2",
        )
        .bind(&company)
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let assignments: Vec<(String,)> = sqlx::query_as(
            "SELECT json_build_object('agentId',a.id,'agentName',a.name,'agentStatus',a.status,
               'revision',s.revision)::text
             FROM skill_assignments s
             JOIN agents a ON a.tenant_id=s.tenant_id AND a.company_id=s.company_id AND a.id=s.agent_id
            WHERE s.company_id=$1::text::uuid AND s.skill_key=$2 AND s.state='assigned'
            ORDER BY a.name, a.id",
        )
        .bind(&company)
        .bind(&key)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let runs: Vec<(String,)> = sqlx::query_as(concat!(
            "SELECT json_build_object('runId',r.run_id,'taskId',r.task_id,'agentId',r.agent_id,
               'runState',ar.state,'inFlight',ar.state IN ('queued','running'),
               'versionId',r.version_id,'version',v.version,'packageDigest',r.package_digest,
               'receiptState',r.state,'recordedAt',",
            iso!("r.created_at"),
            ")::text
             FROM skill_run_receipts r
             JOIN agent_runs ar ON ar.tenant_id=r.tenant_id AND ar.company_id=r.company_id AND ar.id=r.run_id
             JOIN skill_versions v ON v.tenant_id=r.tenant_id AND v.id=r.version_id
            WHERE r.company_id=$1::text::uuid AND r.skill_key=$2
            ORDER BY r.created_at DESC, r.run_id LIMIT $3"
        ))
        .bind(&company)
        .bind(&key)
        .bind(RUNS_MAX)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let drafts: Vec<(String,)> = sqlx::query_as(concat!(
            "SELECT json_build_object('planDraftId',p.plan_draft_id,'planningRunId',p.planning_run_id,
               'status',d.status,'versionId',p.version_id,'version',v.version,
               'packageDigest',p.package_digest,'receiptState',p.state,'recordedAt',",
            iso!("p.created_at"),
            ")::text
             FROM skill_plan_receipts p
             JOIN plan_drafts d ON d.tenant_id=p.tenant_id AND d.company_id=p.company_id AND d.id=p.plan_draft_id
             JOIN skill_versions v ON v.tenant_id=p.tenant_id AND v.id=p.version_id
            WHERE p.company_id=$1::text::uuid AND p.skill_key=$2
            ORDER BY p.created_at DESC, p.plan_draft_id LIMIT $3"
        ))
        .bind(&company)
        .bind(&key)
        .bind(RUNS_MAX)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let all = |rows: Vec<(String,)>| -> Result<Vec<Value>, Problem> {
            rows.iter().map(|(j,)| versions::parse(j)).collect()
        };
        let body = json!({
            "companyId": company, "key": key,
            "installation": installation.map(|j| versions::parse(&j)).transpose()?,
            "assignments": all(assignments)?,
            "runs": all(runs)?,
            "planDrafts": all(drafts)?,
        });
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `SkillVersionFile`: one file of one version, exactly as reviewed and digested.
pub(super) async fn file(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, version)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
    headers: axum::http::HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let company = uuid_param("companyId", &company)?;
        let version = uuid_param("versionId", &version)?;
        let fields = query::fields(raw.as_deref().unwrap_or(""));
        let mut errors = vec![];
        input::check_keys(&fields, &["path"], &mut errors);
        let path = input::text(fields.get("path"), "path", 1, 600, &mut errors)
            .unwrap_or("")
            .to_owned();
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        ensure_company(&mut ctx.tx, &company).await?;
        let v = versions::version(&mut ctx.tx, &version, true).await?;
        if v["companyId"] != company.as_str() {
            return Err(Problem::Missing);
        }
        let entry = v["manifest"]["files"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|f| f["path"] == path.as_str())
            .cloned()
            .ok_or(Problem::Missing)?;
        let content = v["files"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|f| f["path"] == path.as_str())
            .map(|f| f["content"].clone())
            .ok_or(Problem::Missing)?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({
                "versionId": version, "companyId": company, "key": v["key"], "version": v["version"],
                "status": v["status"], "packageDigest": v["packageDigest"],
                "path": entry["path"], "kind": entry["kind"], "bytes": entry["bytes"],
                "digest": entry["digest"], "content": content,
            }))
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
