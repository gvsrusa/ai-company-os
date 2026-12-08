//! Immutable plan-draft skill receipts (06 follow-up; schema in 0209). `record_plan` pins what a
//! draft's planning run is given, in the draft/dispatch transaction; the integrator calls it from
//! plan create/retry with the planner's effective tools. `GET /v1/plan-drafts/{id}/skills` reads
//! them back; a draft created before receipts existed has none ("None recorded").
use super::*;

/// Records what plan draft `draft`'s planning run is given: one receipt per skill assigned to
/// the planner, active or excluded with its reason (ADR-0223 §5 for planning runs).
#[allow(dead_code)]
pub(crate) async fn record_plan(
    tx: &mut Tx,
    tenant: &str,
    company: &str,
    draft: &str,
    planning_run: &str,
    agent: &str,
    tools: &[String],
) -> Result<Vec<Value>, Problem> {
    let items = versions::resolve(tx, company, agent, None, tools).await?;
    for item in &items {
        sqlx::query(
            "INSERT INTO skill_plan_receipts (tenant_id,company_id,plan_draft_id,planning_run_id,agent_id,
               skill_key,version_id,package_digest,installation_revision,state,reason,missing_tools)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,
                     $7::text::uuid,$8,$9,$10,$11,$12)",
        )
        .bind(tenant)
        .bind(company)
        .bind(draft)
        .bind(planning_run)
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
    Ok(items)
}

/// `GET /v1/plan-drafts/{draft_id}/skills`: what the draft's planning run was given, exactly.
pub(super) async fn receipts(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(draft): Path<String>,
    headers: axum::http::HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let draft = uuid_param("draftId", &draft)?;
        let (company, planning_run, agent): (String, String, String) = sqlx::query_as(
            "SELECT company_id::text,planning_run_id::text,agent_id::text FROM plan_drafts
              WHERE id=$1::text::uuid",
        )
        .bind(&draft)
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
                 AND x.created_at>=r.created_at))::text
             FROM skill_plan_receipts r
             JOIN skill_versions v ON v.tenant_id=r.tenant_id AND v.id=r.version_id
            WHERE r.plan_draft_id=$1::text::uuid ORDER BY r.skill_key"
        ))
        .bind(&draft)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let items = rows
            .iter()
            .map(|(j,)| versions::parse(j))
            .collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({"planDraftId":draft,"companyId":company,"planningRunId":planning_run,
                          "agentId":agent,"items":items}))
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
