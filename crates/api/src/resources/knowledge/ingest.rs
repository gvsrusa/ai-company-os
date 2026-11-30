//! Freeze a searchable summary of an acceptance inside its transaction. A failed ingestion
//! has its own savepoint so the human decision and its receipt can still commit.
use super::*;
use sqlx::Error;
pub(in crate::resources) async fn task(
    ctx: &mut TenantScope,
    id: &RequestId,
    t: &Value,
    transition: &str,
    review: &Value,
    cited: &[String],
) -> Result<(), Problem> {
    sqlx::query("SAVEPOINT knowledge_ingest")
        .execute(&mut *ctx.tx)
        .await?;
    let result = summary(ctx, id, t, transition, review, cited).await;
    if result.is_err() {
        sqlx::query("ROLLBACK TO SAVEPOINT knowledge_ingest")
            .execute(&mut *ctx.tx)
            .await?;
    }
    sqlx::query("RELEASE SAVEPOINT knowledge_ingest")
        .execute(&mut *ctx.tx)
        .await?;
    if let Err(error) = result {
        let code = error.as_database_error().and_then(|e| e.code());
        let msg = error
            .as_database_error()
            .map(|e| e.message().to_owned())
            .unwrap_or_else(|| error.to_string());
        let clipped = if msg.encode_utf16().count() > 2000 {
            format!(
                "{}…",
                String::from_utf16_lossy(&msg.encode_utf16().take(1999).collect::<Vec<_>>())
            )
        } else {
            msg
        };
        let failure:String=sqlx::query_scalar("INSERT INTO knowledge_ingest_failures(tenant_id,company_id,subject_type,subject_id,error_code,error,actor_id,correlation_id)
           VALUES($1::text::uuid,$2::text::uuid,'task',$3::text::uuid,$4,$5,$6::text::uuid,$7::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant)
        .bind(t["companyId"].as_str())
        .bind(t["id"].as_str())
        .bind(code.as_deref())
        .bind(&clipped)
        .bind(&ctx.user)
        .bind(&id.0)
        .fetch_one(&mut *ctx.tx)
        .await?;
        change::Change{tenant:&ctx.tenant,user:&ctx.user,id,kind:"knowledge_ingest_failure",key:&failure,version:1}.record(&mut ctx.tx,"knowledge.ingest_failed","KnowledgeIngestFailed",json!({"subjectType":"task","subjectId":t["id"],"errorCode":code.as_deref()}),json!({"failureId":failure,"companyId":t["companyId"],"subjectType":"task","subjectId":t["id"]}))
        .await?;
    }
    Ok(())
}
async fn summary(
    ctx: &mut TenantScope,
    id: &RequestId,
    t: &Value,
    transition: &str,
    review: &Value,
    cited: &[String],
) -> Result<(), Error> {
    let task = t["id"].as_str().unwrap_or("");
    let company = t["companyId"].as_str().unwrap_or("");
    let row = sqlx::query(include_str!("summary_evidence.sql"))
        .bind(company)
        .bind(task)
        .fetch_one(&mut *ctx.tx)
        .await?;
    let evidence_ids: Vec<String> = row.try_get("ids")?;
    if evidence_ids.is_empty() {
        return Ok(());
    }
    let evidence: Value =
        serde_json::from_str(row.try_get("evidence")?).map_err(|e| Error::Decode(Box::new(e)))?;
    let assessed = review["criterionAssessments"]
        .as_array()
        .filter(|a| !a.is_empty())
        .map(|a| {
            let mut obj = json!({});
            for item in a {
                let mut ids = item["evidenceIds"].as_array().cloned().unwrap_or_default();
                ids.sort_by(|a, b| a.as_str().cmp(&b.as_str()));
                obj[(item["position"].as_f64().unwrap_or(0.) as usize).to_string()] =
                    json!({"assessment":item["assessment"],"evidenceIds":ids});
            }
            obj
        });
    let input = serde_json::from_value(json!({
        "title": t["title"],
        "acceptedAt": Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "reason": review["reason"],
        "decisionLink": format!("/t/{}/task/{task}#receipt-h", ctx.tenant),
        "receipt": {"transitionId": transition, "taskVersion": t["version"]},
        "description": t["description"].as_str().filter(|s| !s.is_empty()),
        "criteria": t["acceptanceCriteria"],
        "criteriaVersion": t["version"],
        "assessed": assessed,
        "evidence": evidence,
        "cited": cited
    }))
    .map_err(|e| Error::Decode(Box::new(e)))?;
    let body = aicos_api_core::summary::body(&input, aicos_api_core::summary::BODY_LIMIT);
    let title = recovery::summary_title(&format!(
        "Task accepted: {}",
        t["title"].as_str().unwrap_or("")
    ));
    let source_rev = format!("v{}", row.try_get::<i32, _>("accepted_version")?);
    let item:String=sqlx::query_scalar("INSERT INTO knowledge_items(tenant_id,company_id,scope_type,scope_id,kind,title,body,source_type,source_uri,source_revision,origin_task_id,origin_transition_id,author_type,author_id)
        VALUES($1::text::uuid,$2::text::uuid,'project',$3::text::uuid,'summary',$4,$5,'task_completion',$6,$7,$8::text::uuid,$9::text::uuid,'human',$10::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant)
        .bind(company)
        .bind(t["projectId"].as_str())
        .bind(title)
        .bind(body)
        .bind(format!("/v1/tasks/{task}"))
        .bind(source_rev)
        .bind(task)
        .bind(transition)
        .bind(&ctx.user)
        .fetch_one(&mut *ctx.tx)
        .await?;
    sqlx::query("INSERT INTO knowledge_evidence(tenant_id,company_id,knowledge_item_id,evidence_id) SELECT $1::text::uuid,$2::text::uuid,$3::text::uuid,e::uuid FROM unnest($4::text[]) AS e")
        .bind(&ctx.tenant)
        .bind(company)
        .bind(&item)
        .bind(&evidence_ids)
        .execute(&mut *ctx.tx)
        .await?;
    let meta = json!({"companyId":company,"taskId":task,"sourceType":"task_completion","evidenceCount":evidence_ids.len()});
    let mut payload = meta.clone();
    payload["knowledgeItemId"] = json!(item);
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &item,
        kind: "knowledge_item",
        version: 1,
    }
    .write(
        &mut ctx.tx,
        "human",
        "knowledge.ingested",
        "KnowledgeItemCreated",
        meta,
        payload,
    )
    .await
}

pub(in crate::resources) async fn finish_stale<T: Default>(
    tx: &mut Tx,
    change: &change::Change<'_>,
    company: &str,
    mark: Result<T, sqlx::Error>,
) -> Result<T, Problem> {
    if mark.is_err() {
        sqlx::query("ROLLBACK TO SAVEPOINT knowledge_ingest")
            .execute(&mut **tx)
            .await?;
    }
    sqlx::query("RELEASE SAVEPOINT knowledge_ingest")
        .execute(&mut **tx)
        .await?;
    if let Err(error) = &mark {
        let code = error.as_database_error().and_then(|e| e.code());
        let message = error
            .as_database_error()
            .map(|e| e.message().to_owned())
            .unwrap_or_else(|| error.to_string());
        let failure:String=sqlx::query_scalar("INSERT INTO knowledge_ingest_failures (tenant_id,company_id,subject_type,subject_id,error_code,error,actor_id,correlation_id)
            VALUES ($1::text::uuid,$2::text::uuid,$8,$3::text::uuid,$4,CASE WHEN length($5::text)>2000 THEN left($5,1999)||'…' ELSE $5 END,$6::text::uuid,$7::text::uuid) RETURNING id::text")
            .bind(change.tenant).bind(company).bind(change.key).bind(code.as_deref()).bind(message).bind(change.user).bind(&change.id.0).bind(change.kind).fetch_one(&mut **tx).await?;
        let subject = change.key;
        let failure_change = change::Change {
            key: &failure,
            kind: "knowledge_ingest_failure",
            ..*change
        };
        failure_change.record(tx,"knowledge.ingest_failed","KnowledgeIngestFailed",json!({"subjectType":change.kind,"subjectId":subject,"errorCode":code}),json!({"failureId":failure,"companyId":company,"subjectType":change.kind,"subjectId":subject})).await?;
    }
    Ok(mark.unwrap_or_default())
}
