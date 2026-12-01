use super::*;

pub(super) async fn mark_stale(
    tx: &mut Tx,
    change: &change::Change<'_>,
    company: &str,
    repository: &str,
    before: &str,
    head: Option<&str>,
    actor: &str,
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
            change.write(tx,actor,"knowledge.marked_stale","KnowledgeMarkedStale",json!({"defaultHead":head,"capturedBefore":before,"count":items.len(),"items":&items[..items.len().min(100)]}),json!({"repositoryId":repository,"companyId":company,"defaultHead":head})).await?;
        }
        Ok::<_,sqlx::Error>(())
    }.await;
    crate::resources::knowledge::ingest::finish_stale_as(tx, change, company, actor, mark).await
}
