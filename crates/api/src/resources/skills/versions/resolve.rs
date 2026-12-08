//! The effective skills of one employee (for a task, or a run being created): the installed,
//! approved version of each assigned skill, minus revoked installations and task exclusions, and
//! only when the tools it requires are already the employee's effective tools. The result is the
//! `SkillActivation` DTO; `record_run` writes it as the run's immutable receipts.
use super::*;
use crate::resources::{query, runtime_config};
use axum::extract::RawQuery;
use std::collections::BTreeSet;

/// `SkillActivation.items` for `agent`, against `tools` (the run's or the employee's effective
/// tools) and, when given, `task`'s exclusions.
#[allow(clippy::type_complexity)]
pub(crate) async fn resolve(
    tx: &mut Tx,
    company: &str,
    agent: &str,
    task: Option<&str>,
    tools: &[String],
) -> Result<Vec<Value>, Problem> {
    let rows: Vec<(String, String, String, i32, String, String, String, Vec<String>, bool)> =
        sqlx::query_as(
            "SELECT s.skill_key,i.version_id::text,i.state,i.revision,v.version,v.name,v.package_digest,
                    v.required_tools,
                    EXISTS (SELECT 1 FROM skill_task_exclusions e
                             WHERE e.tenant_id=s.tenant_id AND e.company_id=s.company_id
                               AND e.task_id=$3::text::uuid AND e.skill_key=s.skill_key)
               FROM skill_assignments s
               JOIN skill_installations i
                 ON i.tenant_id=s.tenant_id AND i.company_id=s.company_id AND i.skill_key=s.skill_key
               JOIN skill_versions v ON v.tenant_id=i.tenant_id AND v.id=i.version_id
              WHERE s.company_id=$1::text::uuid AND s.agent_id=$2::text::uuid AND s.state='assigned'
              ORDER BY s.skill_key",
        )
        .bind(company)
        .bind(agent)
        .bind(task)
        .fetch_all(&mut **tx)
        .await?;
    let have: BTreeSet<&str> = tools.iter().map(String::as_str).collect();
    Ok(rows
        .into_iter()
        .map(
            |(key, version_id, state, revision, version, name, digest, required, excluded)| {
                let missing: Vec<&String> = required
                    .iter()
                    .filter(|t| !have.contains(t.as_str()))
                    .collect();
                let reason = if state == "revoked" {
                    Some("revoked")
                } else if excluded {
                    Some("excludedForTask")
                } else if !missing.is_empty() {
                    Some("missingTools")
                } else {
                    None
                };
                json!({
                    "key": key, "name": name, "versionId": version_id, "version": version,
                    "packageDigest": digest, "installationRevision": revision,
                    "requiredTools": required,
                    "state": if reason.is_some() { "excluded" } else { "active" },
                    "reason": reason,
                    "missingTools": if reason == Some("missingTools") { json!(missing) } else { json!([]) },
                })
            },
        )
        .collect())
}

/// Records what run `run` (just inserted, still queued) is given: one immutable receipt per
/// assigned skill, active or excluded with its reason. Runs in the run's creating transaction.
pub(crate) async fn record_run(
    tx: &mut Tx,
    tenant: &str,
    company: &str,
    task: &str,
    agent: &str,
    run: &str,
    tools: &[String],
) -> Result<(), Problem> {
    for item in resolve(tx, company, agent, Some(task), tools).await? {
        sqlx::query(
            "INSERT INTO skill_run_receipts (tenant_id,company_id,run_id,task_id,agent_id,skill_key,
               version_id,package_digest,installation_revision,state,reason,missing_tools)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,
                     $7::text::uuid,$8,$9,$10,$11,$12)",
        )
        .bind(tenant)
        .bind(company)
        .bind(run)
        .bind(task)
        .bind(agent)
        .bind(item["key"].as_str())
        .bind(item["versionId"].as_str())
        .bind(item["packageDigest"].as_str())
        .bind(item["installationRevision"].as_i64().map(|n| n as i32))
        .bind(item["state"].as_str())
        .bind(item["reason"].as_str())
        .bind(manifest::strings(&item["missingTools"]))
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

/// The employee's effective tools as a new run would hold them: its grants that the company's
/// current policy allows and that exist (built-ins, or tools of an active connection).
pub(crate) async fn agent_tools(
    tx: &mut Tx,
    company: &str,
    agent: &str,
) -> Result<Vec<String>, Problem> {
    let granted: Vec<String> =
        sqlx::query_scalar("SELECT allowed_tools FROM agents WHERE id=$1::text::uuid")
            .bind(agent)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or(Problem::Missing)?;
    let policy = runtime_config::policy(tx, company).await?;
    let allowed = manifest::strings(&policy["allowedTools"]);
    let integrations = runtime_config::grants::active_tools(tx, company).await?;
    Ok(granted
        .into_iter()
        .filter(|t| {
            allowed.contains(t)
                && (crate::resources::blueprints::BUILTIN.contains(&t.as_str())
                    || integrations.contains(t))
        })
        .collect())
}

/// `GET /v1/agents/{agent_id}/skill-activation[?taskId=]`: what a new run of this employee (for
/// that task) would be given now, with every excluded skill and its reason.
pub(super) async fn activation(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(agent): Path<String>,
    RawQuery(raw): RawQuery,
    headers: axum::http::HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let agent = uuid_param("agentId", &agent)?;
        let fields = query::fields(raw.as_deref().unwrap_or(""));
        let mut errors = vec![];
        let task = fields
            .contains_key("taskId")
            .then(|| query::uuid(&fields, "taskId", &mut errors).map(str::to_ascii_lowercase))
            .flatten();
        input::check_keys(&fields, &["taskId"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let (company, _, _) = agent_company(&mut ctx.tx, &agent).await?;
        if let Some(task) = &task {
            let same: Option<bool> = sqlx::query_scalar(
                "SELECT company_id=$2::text::uuid FROM tasks WHERE id=$1::text::uuid",
            )
            .bind(task)
            .bind(&company)
            .fetch_optional(&mut *ctx.tx)
            .await?;
            if same != Some(true) {
                return Err(Problem::Missing);
            }
        }
        let tools = agent_tools(&mut ctx.tx, &company, &agent).await?;
        let items = resolve(&mut ctx.tx, &company, &agent, task.as_deref(), &tools).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({"agentId":agent,"companyId":company,"taskId":task,
                          "effectiveTools":tools,"items":items}))
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `GET /v1/runs/{run_id}/skills`: what the run was given, exactly (key, version, digest), and
/// whether each active skill was revoked or excluded since.
pub(super) async fn receipts(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    headers: axum::http::HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let run = uuid_param("runId", &run)?;
        let (company, task, agent): (String, String, String) = sqlx::query_as(
            "SELECT company_id::text,task_id::text,agent_id::text FROM agent_runs WHERE id=$1::text::uuid",
        )
        .bind(&run)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        let rows: Vec<(String,)> = sqlx::query_as(concat!(
            "SELECT json_build_object('key',r.skill_key,'name',v.name,'versionId',r.version_id,
               'version',v.version,'packageDigest',r.package_digest,
               'installationRevision',r.installation_revision,'requiredTools',v.required_tools,
               'source',v.source,'publisher',json_build_object('kind',v.publisher_kind,'name',v.publisher_name),
               'state',r.state,'reason',r.reason,'missingTools',r.missing_tools,'recordedAt',",
            iso!("r.created_at"),
            ",'revokedSince',(SELECT json_build_object('reason',x.reason,'revokedAt',",
            iso!("x.created_at"),
            ") FROM skill_revocations x WHERE x.tenant_id=r.tenant_id AND x.version_id=r.version_id
                 AND x.created_at>=r.created_at),
               'excludedSince',(SELECT ",
            iso!("e.created_at"),
            " FROM skill_task_exclusions e WHERE e.tenant_id=r.tenant_id AND e.company_id=r.company_id
                 AND e.task_id=r.task_id AND e.skill_key=r.skill_key AND r.state='active'))::text
             FROM skill_run_receipts r
             JOIN skill_versions v ON v.tenant_id=r.tenant_id AND v.id=r.version_id
            WHERE r.run_id=$1::text::uuid ORDER BY r.skill_key"
        ))
        .bind(&run)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let items = rows
            .iter()
            .map(|(j,)| parse(j))
            .collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({"runId":run,"companyId":company,"taskId":task,"agentId":agent,"items":items}))
                .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
