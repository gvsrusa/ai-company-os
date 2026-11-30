use super::*;

const CHANGED: Problem = Problem::ReviewConflict(
    "knowledge_correction_changed",
    "This knowledge was corrected again since the page was opened. Reload to review the current correction.",
);
macro_rules! lineage_query{
    ($($suffix:expr),+) =>{concat!("WITH RECURSIVE wanted AS (SELECT $2::text::uuid AS id),",include_str!("lineage.sql"),$($suffix),+)};
}
pub(super) async fn decide(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    submit(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn locked_correction(ctx: &mut TenantScope, key: &str) -> Result<PgRow, Problem> {
    // Re-read after waiting. A correction can add a successor while the first lock is pending.
    let mut held = Vec::<String>::new();
    for _ in 0..8 {
        let ids:Vec<String>=sqlx::query_scalar(lineage_query!(" SELECT k.id::text FROM knowledge_items k JOIN chain c ON c.cur_id=k.id WHERE k.tenant_id=$1::text::uuid ORDER BY k.id FOR SHARE OF k")).bind(&ctx.tenant).bind(key).fetch_all(&mut *ctx.tx).await?;
        if ids == held {
            return sqlx::query(lineage_query!(include_str!("corrections.sql")," SELECT status,superseded_by::text,CASE WHEN status='superseded' THEN head_id::text END AS head,status='superseded' AND head_status='invalidated' AS invalidated,date_trunc('milliseconds',coalesce(successor_at,invalidated_at)) AS cutoff FROM corrections WHERE coalesce(successor_at,invalidated_at) IS NOT NULL")).bind(&ctx.tenant).bind(key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing);
        }
        held = ids;
    }
    Err(CHANGED)
}

async fn existing(
    ctx: &mut TenantScope,
    key: &str,
    transition: &str,
    head: Option<&str>,
    invalidated: bool,
) -> Result<Option<Value>, Problem> {
    let doc: Option<String> = sqlx::query_scalar(include_str!("review.sql"))
        .bind(&ctx.tenant)
        .bind(key)
        .bind(transition)
        .bind(head)
        .bind(invalidated)
        .fetch_optional(&mut *ctx.tx)
        .await?;
    doc.map(|s| serde_json::from_str(&s).map_err(|_| Problem::Internal))
        .transpose()
}

async fn submit(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param("knowledgeId", key)?;
    let input = review_fields::parse(&req)?;
    let transition = input["transitionId"].as_str().ok_or(Problem::Internal)?;
    let current = locked_correction(&mut ctx, &key).await?;
    let kind: &str = current.try_get("status")?;
    let successor: Option<&str> = current.try_get("superseded_by")?;
    let head: Option<&str> = current.try_get("head")?;
    let invalidated: bool = current.try_get("invalidated")?;
    let shown = &input["correction"];
    if shown["kind"] != kind
        || (kind == "superseded"
            && (shown["successorId"].as_str() != successor
                || shown["currentId"].as_str() != head
                || shown["currentInvalidated"] != invalidated))
    {
        return Err(CHANGED);
    }
    let accepted=sqlx::query("SELECT a.task_id::text,a.company_id::text,a.reviewed_run_id::text,t.project_id::text FROM task_acceptance_receipts a JOIN tasks t ON t.tenant_id=a.tenant_id AND t.id=a.task_id
        WHERE a.tenant_id=$1::text::uuid AND a.transition_id=$2::text::uuid AND a.created_at<$3 AND EXISTS(
        SELECT 1 FROM knowledge_receipts r JOIN agent_runs ar ON ar.tenant_id=r.tenant_id AND ar.id=r.run_id
        WHERE r.tenant_id=a.tenant_id AND r.run_id=a.reviewed_run_id AND ar.task_id=a.task_id AND r.knowledge_item_id=$4::text::uuid)")
        .bind(&ctx.tenant).bind(transition).bind(current.try_get::<DateTime<Utc>,_>("cutoff")?).bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    if let Some(review) = existing(&mut ctx, &key, transition, head, invalidated).await? {
        ctx.tx.commit().await?;
        return Ok(Entity(json!({"created":false,"review":review})).into_response());
    }
    let company: &str = accepted.try_get("company_id")?;
    let project: &str = accepted.try_get("project_id")?;
    let original: &str = accepted.try_get("task_id")?;
    let outcome = input["outcome"].as_str().ok_or(Problem::Internal)?;
    sqlx::query("SAVEPOINT follow_up")
        .execute(&mut *ctx.tx)
        .await?;
    let follow_up: Option<String> = if outcome == "follow_up" {
        Some(sqlx::query_scalar("INSERT INTO tasks (tenant_id,company_id,project_id,title,acceptance_criteria,source,created_by) VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::jsonb,'human',$6::text::uuid) RETURNING id::text")
            .bind(&ctx.tenant).bind(company).bind(project).bind(input["title"].as_str()).bind(input["acceptanceCriteria"].to_string()).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?)
    } else {
        None
    };
    let decision:Option<String>=sqlx::query_scalar("INSERT INTO knowledge_acceptance_reviews(tenant_id,company_id,knowledge_item_id,transition_id,task_id,reviewed_run_id,correction_kind,successor_id,head_id,head_invalidated,outcome,reason,follow_up_task_id,created_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6::text::uuid,$7,$8::text::uuid,$9::text::uuid,$10,$11,$12,$13::text::uuid,$14::text::uuid)
        ON CONFLICT DO NOTHING RETURNING id::text")
        .bind(&ctx.tenant).bind(company).bind(&key).bind(transition).bind(original).bind(accepted.try_get::<&str,_>("reviewed_run_id")?).bind(kind).bind(successor).bind(head).bind(invalidated).bind(outcome).bind(input["reason"].as_str()).bind(&follow_up).bind(&ctx.user).fetch_optional(&mut *ctx.tx).await?;
    if let Some(review) = decision.as_ref() {
        if let Some(task) = &follow_up {
            change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key:task,kind:"task",version:1}.record(&mut ctx.tx,"task.created","TaskCreated",json!({"projectId":project,"title":input["title"],"source":"human","followsTaskId":original,"knowledgeReviewId":review}),json!({"taskId":task,"projectId":project})).await?;
        }
        audit(&mut ctx,id,&key,"knowledge.accepted_work_reviewed","KnowledgeAcceptedWorkReviewed",
            json!({"reviewId":review,"transitionId":transition,"taskId":original,"outcome":outcome,"followUpTaskId":follow_up,"correction":kind,"headId":head}),
            json!({"knowledgeId":key,"reviewId":review,"transitionId":transition,"outcome":outcome,"followUpTaskId":follow_up})).await?;
    } else {
        // The competing transaction committed its decision. Discard our tentative task.
        sqlx::query("ROLLBACK TO SAVEPOINT follow_up")
            .execute(&mut *ctx.tx)
            .await?;
    }
    let review = existing(&mut ctx, &key, transition, head, invalidated)
        .await?
        .ok_or(CHANGED)?;
    ctx.tx.commit().await?;
    let created = decision.is_some();
    Ok((
        if created {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        Entity(json!({"created":created,"review":review})),
    )
        .into_response())
}
