//! Batch revocation of a reviewed set of installed revisions (agent.manage).
//!
//! The preview names the selected versions and everything their revocation affects that the
//! reviewer may see — assignments, queued/running runs given them and plan drafts pinned to them —
//! with an impact digest over exactly that. Confirming re-reads the impact under the activation
//! lock and every selected key's lock (taken in key order) and revokes all of them, or nothing
//! when the impact changed: an assignment or install that raced it, or a run that started or
//! finished with one of them.
use super::*;
use crate::idempotency::PostKey;
use crate::resources::{change::Change, ensure_company};

const BATCH_MAX: usize = 50;

/// The selected versions and their visible impact, with its digest. Every selected version must
/// be the installed, active version of its skill in `company`.
async fn impact(tx: &mut Tx, company: &str, ids: &[String]) -> Result<Value, Problem> {
    #[allow(clippy::type_complexity)]
    let rows: Vec<(String, String, i32, String, String, String)> = sqlx::query_as(
        "SELECT i.version_id::text,i.skill_key,i.revision,v.version,v.package_digest,v.name
           FROM skill_installations i JOIN skill_versions v ON v.tenant_id=i.tenant_id AND v.id=i.version_id
          WHERE i.company_id=$1::text::uuid AND i.version_id = ANY($2::text[]::uuid[]) AND i.state='active'
          ORDER BY i.skill_key",
    )
    .bind(company)
    .bind(ids)
    .fetch_all(&mut **tx)
    .await?;
    let missing: Vec<Value> = ids
        .iter()
        .enumerate()
        .filter(|(_, id)| !rows.iter().any(|r| &r.0 == *id))
        .map(|(i, _)| json!({"path": format!("versionIds.{i}"), "message": "not the installed, active version of its skill in this company"}))
        .collect();
    if !missing.is_empty() {
        return Err(Problem::CodedConflict(
            "conflict",
            "Only installed, active versions can be revoked. Nothing changed. Reload and review the current set."
                .into(),
            Some(Value::Array(missing)),
        ));
    }
    let keys: Vec<String> = rows.iter().map(|r| r.1.clone()).collect();
    let assignments: Vec<(String, String, String, i32)> = sqlx::query_as(
        "SELECT a.id::text,a.name,s.skill_key,s.revision
           FROM skill_assignments s
           JOIN agents a ON a.tenant_id=s.tenant_id AND a.company_id=s.company_id AND a.id=s.agent_id
          WHERE s.company_id=$1::text::uuid AND s.skill_key = ANY($2) AND s.state='assigned'
          ORDER BY s.skill_key, a.id",
    )
    .bind(company)
    .bind(&keys)
    .fetch_all(&mut **tx)
    .await?;
    let runs: Vec<(String, String, String, String, String)> = sqlx::query_as(
        "SELECT r.run_id::text,r.task_id::text,r.agent_id::text,r.skill_key,ar.state
           FROM skill_run_receipts r
           JOIN agent_runs ar ON ar.tenant_id=r.tenant_id AND ar.company_id=r.company_id AND ar.id=r.run_id
          WHERE r.company_id=$1::text::uuid AND r.version_id = ANY($2::text[]::uuid[])
            AND r.state='active' AND ar.state IN ('queued','running')
          ORDER BY r.run_id, r.skill_key",
    )
    .bind(company)
    .bind(ids)
    .fetch_all(&mut **tx)
    .await?;
    let drafts: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT p.plan_draft_id::text,p.skill_key,d.status
           FROM skill_plan_receipts p
           JOIN plan_drafts d ON d.tenant_id=p.tenant_id AND d.company_id=p.company_id AND d.id=p.plan_draft_id
          WHERE p.company_id=$1::text::uuid AND p.version_id = ANY($2::text[]::uuid[])
            AND p.state='active' AND d.status IN ('draft','generating')
          ORDER BY p.plan_draft_id, p.skill_key",
    )
    .bind(company)
    .bind(ids)
    .fetch_all(&mut **tx)
    .await?;
    // The digest covers what the reviewer decides on, not transient states (queued → running).
    let digest = value_digest(&json!({
        "companyId": company,
        "versions": rows.iter().map(|r| json!([r.0, r.1, r.2, r.4])).collect::<Vec<_>>(),
        "assignments": assignments.iter().map(|a| json!([a.0, a.2, a.3])).collect::<Vec<_>>(),
        "runs": runs.iter().map(|r| json!([r.0, r.3])).collect::<Vec<_>>(),
        "planDrafts": drafts.iter().map(|d| json!([d.0, d.1])).collect::<Vec<_>>(),
    }));
    Ok(json!({
        "companyId": company,
        "versions": rows.iter().map(|(id, key, rev, version, digest, name)| json!({
            "versionId": id, "key": key, "name": name, "version": version, "packageDigest": digest,
            "installationRevision": rev })).collect::<Vec<_>>(),
        "assignments": assignments.iter().map(|(agent, name, key, rev)| json!({
            "agentId": agent, "agentName": name, "key": key, "revision": rev })).collect::<Vec<_>>(),
        "runs": runs.iter().map(|(run, task, agent, key, state)| json!({
            "runId": run, "taskId": task, "agentId": agent, "key": key, "state": state }))
            .collect::<Vec<_>>(),
        "planDrafts": drafts.iter().map(|(draft, key, status)| json!({
            "planDraftId": draft, "key": key, "status": status })).collect::<Vec<_>>(),
        "impactDigest": digest,
    }))
}

/// `POST /v1/companies/{company_id}/skill-revocation-previews`: what revoking this set would
/// affect, and the digest a confirmation binds. Writes nothing.
pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    let rid = id.clone();
    async move {
        let mut ctx = scope(&app, req.headers(), None, "agent.manage").await?;
        let company = uuid_param("companyId", &company)?;
        let obj = input::object(&req)?;
        let mut errors = vec![];
        input::check_keys(obj, &["versionIds"], &mut errors);
        let ids = uuids(obj, "versionIds", BATCH_MAX, &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        ensure_company(&mut ctx.tx, &company).await?;
        let body = impact(&mut ctx.tx, &company, &ids).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&rid))
}

/// `POST /v1/companies/{company_id}/skill-revocation-batches` (Idempotency-Key required).
pub(super) async fn confirm(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    confirm_inner(&app, &id, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn confirm_inner(
    app: &App,
    id: &RequestId,
    company: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "agent.manage").await?;
    let company = uuid_param("companyId", company)?;
    versions::idempotency_key(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    input::check_keys(obj, &["versionIds", "impactDigest", "reason"], &mut errors);
    let ids = uuids(obj, "versionIds", BATCH_MAX, &mut errors);
    let reviewed = match obj.get("impactDigest").and_then(Value::as_str) {
        Some(d) if input::content_digest(d) => d.to_owned(),
        _ => {
            errors.push(issue("impactDigest", "must be sha256:<64 lowercase hex>"));
            String::new()
        }
    };
    let reason = input::text(obj.get("reason"), "reason", 1, 500, &mut errors)
        .unwrap_or("")
        .to_owned();
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &Value::Object(obj.clone()),
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    ensure_company(&mut ctx.tx, &company).await?;
    versions::lock_activation(&mut ctx.tx, &ctx.tenant).await?;
    let mut keys: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT skill_key FROM skill_versions
          WHERE company_id=$1::text::uuid AND id = ANY($2::text[]::uuid[])",
    )
    .bind(&company)
    .bind(&ids)
    .fetch_all(&mut *ctx.tx)
    .await?;
    keys.sort();
    for key in &keys {
        versions::lock_key(&mut ctx.tx, &company, key).await?;
    }
    let now = impact(&mut ctx.tx, &company, &ids).await?;
    if now["impactDigest"] != reviewed.as_str() {
        return Err(versions::stale(
            "What this revocation affects changed since you reviewed it (an assignment, installation, run or plan draft). Nothing was revoked. Review the current impact and confirm again.".into(),
        ));
    }
    let mut revisions = vec![];
    let mut digests = vec![];
    let mut ordered = vec![];
    for v in now["versions"].as_array().into_iter().flatten() {
        let vid = v["versionId"].as_str().unwrap_or("");
        let key = v["key"].as_str().unwrap_or("");
        let next = v["installationRevision"].as_i64().unwrap_or(0) as i32 + 1;
        sqlx::query(
            "INSERT INTO skill_revocations (tenant_id,company_id,skill_key,version_id,installation_revision,reason,revoked_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5,$6,$7::text::uuid)",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(key)
        .bind(vid)
        .bind(next)
        .bind(&reason)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
        sqlx::query(
            "UPDATE skill_installations SET state='revoked',revision=$3,updated_by=$4::text::uuid
              WHERE company_id=$1::text::uuid AND skill_key=$2",
        )
        .bind(&company)
        .bind(key)
        .bind(next)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
        ordered.push(vid.to_owned());
        digests.push(v["packageDigest"].as_str().unwrap_or("").to_owned());
        revisions.push(next);
    }
    let count = |k: &str| now[k].as_array().map_or(0, Vec::len) as i32;
    let fenced: std::collections::BTreeSet<&str> = now["runs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| r["runId"].as_str())
        .collect();
    let drafts: std::collections::BTreeSet<&str> = now["planDrafts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| r["planDraftId"].as_str())
        .collect();
    let batch: String = sqlx::query_scalar(
        "INSERT INTO skill_revocation_batches (tenant_id,company_id,impact_digest,version_ids,package_digests,
           installation_revisions,assignment_count,fenced_run_count,plan_draft_count,reason,revoked_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text[]::uuid[],$5,$6,$7,$8,$9,$10,$11::text::uuid)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&reviewed)
    .bind(&ordered)
    .bind(&digests)
    .bind(&revisions)
    .bind(count("assignments"))
    .bind(fenced.len() as i32)
    .bind(drafts.len() as i32)
    .bind(&reason)
    .bind(&ctx.user)
    .fetch_one(&mut *ctx.tx)
    .await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &batch,
        kind: "skill_revocation_batch",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "skill.batch_revoked",
        "SkillBatchRevoked",
        json!({"companyId":company,"versionIds":ordered,"packageDigests":digests,
               "installationRevisions":revisions,"impactDigest":reviewed,"reason":reason,
               "assignments":count("assignments"),"fencedRuns":fenced.len(),"planDrafts":drafts.len()}),
        json!({"companyId":company,"batchId":batch,"versionIds":ordered}),
    )
    .await?;
    let created: String = sqlx::query_scalar(concat!(
        "SELECT ",
        iso!("created_at"),
        " FROM skill_revocation_batches WHERE id=$1::text::uuid"
    ))
    .bind(&batch)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let body = json!({
        "id": batch, "companyId": company, "impactDigest": reviewed, "reason": reason,
        "revokedBy": {"id": ctx.user, "you": true}, "createdAt": created,
        "versions": now["versions"].as_array().into_iter().flatten().zip(&revisions)
            .map(|(v, r)| json!({"versionId": v["versionId"], "key": v["key"], "name": v["name"],
                                  "version": v["version"], "packageDigest": v["packageDigest"],
                                  "installationRevision": r}))
            .collect::<Vec<_>>(),
        "assignmentCount": count("assignments"),
        "fencedRuns": fenced.len(),
        "planDrafts": drafts.len(),
    });
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &body)
        .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}
