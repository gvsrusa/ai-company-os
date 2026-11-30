use super::*;

pub(super) async fn mark_stale(
    tx: &mut Tx,
    change: &change::Change<'_>,
    company: &str,
    repository: &str,
    before: &str,
    head: Option<&str>,
) -> Result<(), Problem> {
    let uri: String =
        sqlx::query_scalar("SELECT source_uri FROM repositories WHERE id=$1::text::uuid")
            .bind(repository)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or(Problem::Missing)?;
    let base = uri.trim_end_matches('/').to_lowercase();
    let head = head.map(str::to_lowercase);
    sqlx::query("SAVEPOINT knowledge_ingest")
        .execute(&mut **tx)
        .await?;
    let mark=async {
        let items:Vec<String>=sqlx::query_scalar("UPDATE knowledge_items SET status='stale'
            WHERE company_id=$1::text::uuid AND source_type='repository' AND status='current'
            AND captured_at<$2::text::timestamptz AND (lower(source_uri)=$3 OR starts_with(lower(source_uri),$3 || '/'))
            AND ($4::text IS NULL OR NOT coalesce(lower(source_revision)=$4 OR (length(source_revision)>=7 AND starts_with($4,lower(source_revision))),false))
            RETURNING id::text").bind(company).bind(before).bind(base).bind(&head).fetch_all(&mut **tx).await?;
        if !items.is_empty() {
            let change=change::Change{key:repository,kind:"repository",..*change};
            change.write(tx,"human","knowledge.marked_stale","KnowledgeMarkedStale",json!({"defaultHead":head,"capturedBefore":before,"count":items.len(),"items":&items[..items.len().min(100)]}),json!({"repositoryId":repository,"companyId":company,"defaultHead":head})).await?;
        }
        Ok::<_,sqlx::Error>(())
    }.await;
    if mark.is_err() {
        sqlx::query("ROLLBACK TO SAVEPOINT knowledge_ingest")
            .execute(&mut **tx)
            .await?;
    }
    sqlx::query("RELEASE SAVEPOINT knowledge_ingest")
        .execute(&mut **tx)
        .await?;
    if let Err(error) = mark {
        let code = error.as_database_error().and_then(|e| e.code());
        let message = error
            .as_database_error()
            .map(|e| e.message().to_owned())
            .unwrap_or_else(|| error.to_string());
        let failure:String=sqlx::query_scalar("INSERT INTO knowledge_ingest_failures (tenant_id,company_id,subject_type,subject_id,error_code,error,actor_id,correlation_id)
            VALUES ($1::text::uuid,$2::text::uuid,'pull_request',$3::text::uuid,$4,CASE WHEN length($5::text)>2000 THEN left($5,1999)||'…' ELSE $5 END,$6::text::uuid,$7::text::uuid) RETURNING id::text")
            .bind(change.tenant).bind(company).bind(change.key).bind(code.as_deref()).bind(message).bind(change.user).bind(&change.id.0).fetch_one(&mut **tx).await?;
        let subject = change.key;
        let failure_change = change::Change {
            key: &failure,
            kind: "knowledge_ingest_failure",
            ..*change
        };
        failure_change.record(tx,"knowledge.ingest_failed","KnowledgeIngestFailed",json!({"subjectType":"pull_request","subjectId":subject,"errorCode":code}),json!({"failureId":failure,"companyId":company,"subjectType":"pull_request","subjectId":subject})).await?;
    }
    Ok(())
}
