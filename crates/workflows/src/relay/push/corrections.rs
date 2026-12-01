use super::*;

pub(super) async fn candidates(tx: &mut Tx, ev: &Event) -> Result<Vec<Candidate>> {
    let mut ids = Vec::new();
    if ev.kind == "KnowledgeItemInvalidated" {
        ids.extend(payload_id(ev, "knowledgeItemId"));
    } else {
        let supersedes = &ev.payload["supersedes"];
        let refs = supersedes
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_else(|| std::slice::from_ref(supersedes));
        ids.extend(
            refs.iter()
                .filter_map(|id| Uuid::parse_str(id.as_str()?).ok().map(|id| id.to_string()))
                .take(100),
        );
    }
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let all = people::roles(
        tx,
        "task.write",
        &["owner", "admin", "member", "auditor"],
        None,
    )
    .await?;
    let rows = sqlx::query_as::<_, (String, String, Option<String>, Option<bool>, Vec<String>)>(
        include_str!("corrections.sql"),
    )
    .bind(ids)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(id, company, head, invalidated, mut reviewers)| {
            reviewers.retain(|user| all.contains(user));
            if reviewers.is_empty() {
                return None;
            }
            let version = match head {
                Some(head) => format!(
                    "{head}:{}",
                    if invalidated == Some(true) {
                        "invalidated"
                    } else {
                        "current"
                    }
                ),
                None => "invalidated".to_owned(),
            };
            Some((
                "knowledge_reopened".into(),
                "knowledge_item".into(),
                id.clone(),
                company,
                format!("knowledge_reopened:{id}:{version}"),
                Some(reviewers),
            ))
        })
        .collect())
}
