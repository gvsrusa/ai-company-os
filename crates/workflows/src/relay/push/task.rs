use super::*;

pub(super) async fn rework(tx: &mut Tx, task: &str) -> Result<Option<Candidate>> {
    let row = sqlx::query_as::<_, (String, String, String, Option<String>)>(
        "SELECT t.id::text,t.company_id::text,x.id::text,CASE
            WHEN im.state='active' AND im.role=ANY($2::text[]) THEN r.initiated_by::text
            WHEN cm.state='active' AND cm.role=ANY($2::text[]) THEN t.created_by::text
          END
          FROM tasks t JOIN LATERAL (
            SELECT id,reviewed_run_id FROM task_transitions WHERE task_id=t.id
              AND from_state='in_review' AND to_state='ready'
            ORDER BY created_at DESC,id DESC LIMIT 1
          ) x ON true
          LEFT JOIN agent_runs r ON r.id=x.reviewed_run_id
          LEFT JOIN memberships im ON im.tenant_id=t.tenant_id AND im.user_id=r.initiated_by
          LEFT JOIN memberships cm ON cm.tenant_id=t.tenant_id AND cm.user_id=t.created_by
          LEFT JOIN LATERAL (
             SELECT state,run_id,created_at FROM task_run_intents WHERE task_id=t.id
             ORDER BY created_at DESC,id DESC LIMIT 1
          ) i ON true
          WHERE t.id=$1::text::uuid AND t.state='ready'
             AND NOT EXISTS (SELECT 1 FROM agent_runs z
                   WHERE z.feedback_transition_id=x.id AND z.outcome IS DISTINCT FROM 'dispatch_failed')
             AND (i.state IS DISTINCT FROM 'failed' OR EXISTS (
                   SELECT 1 FROM agent_runs z WHERE z.task_id=t.id AND z.created_at>i.created_at
                    AND z.id IS DISTINCT FROM i.run_id))",
    ).bind(task).bind(
        ["owner", "admin", "member", "auditor"].into_iter()
            .filter(|role| aicos_authz::can(role,"run.start")).collect::<Vec<_>>()
    ).fetch_optional(&mut **tx).await?;
    let Some((id, company, transition, holder)) = row else {
        return Ok(None);
    };
    let recipients = match holder {
        Some(user) => vec![user],
        None => people::roles(tx, "run.start", &["owner", "admin"], None).await?,
    };
    Ok(Some((
        "rework_requested".into(),
        "task".into(),
        id,
        company,
        format!("rework:{transition}"),
        Some(recipients),
    )))
}

pub(super) async fn migrations(tx: &mut Tx, id: &str) -> Result<Vec<Candidate>> {
    Ok(sqlx::query_as(
        "SELECT 'migration_ready','consumer_migration',m.id::text,m.company_id::text,
                'migration:'||m.id||':'||COALESCE(x.id::text,t.state),NULL::text[]
           FROM consumer_migrations m
           JOIN tasks t ON t.id=m.migration_task_id
           JOIN interface_versions v ON v.id=m.interface_version_id
           LEFT JOIN LATERAL (
             SELECT id FROM task_transitions WHERE task_id=t.id AND to_state=t.state
             ORDER BY created_at DESC,id DESC LIMIT 1
           ) x ON true
          WHERE t.id=$1::text::uuid AND m.status IN ('pending','in_progress')
            AND v.lifecycle='deprecated' AND t.state IN ('accepted','cancelled')",
    )
    .bind(id)
    .fetch_all(&mut **tx)
    .await?)
}
