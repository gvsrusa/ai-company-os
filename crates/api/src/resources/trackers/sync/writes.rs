use super::*;

pub(super) fn raced() -> Problem {
    Problem::ResourceConflict(
        "The task changed while the tracker was being read. Nothing was changed; sync again.",
    )
}
pub(super) async fn pull(
    tx: &mut Tx,
    c: &change::Change<'_>,
    p: &Prepared,
    title: Option<&str>,
    description: Option<&str>,
    cancel: bool,
) -> Result<(i32, Vec<&'static str>), Problem> {
    let mut version: i32 =
        sqlx::query_scalar("SELECT version FROM tasks WHERE id=$1::text::uuid FOR UPDATE")
            .bind(c.key)
            .fetch_one(&mut **tx)
            .await?;
    if version != p.version {
        return Err(raced());
    }
    let mut changed = vec![];
    if title.is_some() {
        changed.push("title");
    }
    if description.is_some() {
        changed.push("description");
    }
    if !changed.is_empty() {
        version=sqlx::query_scalar("UPDATE tasks SET title=coalesce($2,title),description=coalesce($3,description) WHERE id=$1::text::uuid RETURNING version").bind(c.key).bind(title).bind(description).fetch_one(&mut **tx).await?;
        audit_as(tx,c,p.actor,"task.updated","TaskUpdated",json!({"changed":changed,"fromVersion":p.version,"toVersion":version,"via":"tracker_sync","linkId":p.link["id"]})).await?;
    }
    if cancel {
        version = sqlx::query_scalar(
            "UPDATE tasks SET state='cancelled' WHERE id=$1::text::uuid RETURNING version",
        )
        .bind(c.key)
        .fetch_one(&mut **tx)
        .await?;
        let reason = format!(
            "The linked GitHub issue #{} was closed (tracker sync).",
            p.number
        );
        sqlx::query("INSERT INTO task_transitions (tenant_id,company_id,task_id,from_state,to_state,actor_type,actor_id,reason,correlation_id) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,'cancelled',$8,$5::text::uuid,$6,$7::text::uuid)").bind(c.tenant).bind(&p.company).bind(c.key).bind(&p.state).bind(c.user).bind(&reason).bind(&c.id.0).bind(p.actor).execute(&mut **tx).await?;
        changed.push("state");
        audit_as(
            tx,
            c,
            p.actor,
            "task.cancelled",
            "TaskTransitioned",
            json!({"from":p.state,"to":"cancelled","reason":reason,"linkId":p.link["id"]}),
        )
        .await?;
    }
    Ok((version, changed))
}
pub(super) async fn mark(
    tx: &mut Tx,
    p: &Prepared,
    status: &str,
    version: i32,
    updated: &str,
    text: bool,
) -> Result<(), Problem> {
    let id = p.link["id"].as_str();
    let (current, policy): (i32, String) = sqlx::query_as(
        "SELECT version,conflict_policy FROM tracker_links WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(id)
    .fetch_one(&mut **tx)
    .await?;
    let moved = p.link["version"] != current;
    if moved && p.link["conflictPolicy"] != policy {
        return Err(Problem::ResourceConflict(
            "The link changed during the sync (conflict policy). Nothing was recorded; sync again.",
        ));
    }
    sqlx::query("UPDATE tracker_links SET last_synced_at=date_trunc('milliseconds',clock_timestamp()),last_sync_status=$2,last_sync_error=NULL,
        local_version_synced=$3,external_updated_at=$4::text::timestamptz,needs_sync=($5 AND needs_sync),
        tracker_text_at=CASE WHEN $6 THEN coalesce(tracker_text_at,date_trunc('milliseconds',clock_timestamp())) ELSE tracker_text_at END WHERE id=$1::text::uuid")
        .bind(id).bind(status).bind(version).bind(updated).bind(moved).bind(text).execute(&mut **tx).await?;
    Ok(())
}
pub(super) async fn conflict(tx: &mut Tx, id: &str) -> Result<Value, Problem> {
    let doc: String = sqlx::query_scalar(concat!(
        include_str!("../conflicts.sql"),
        " WHERE c.id=$1::text::uuid"
    ))
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    serde_json::from_str(&doc).map_err(|_| Problem::Internal)
}
pub(super) async fn record_conflict(
    tx: &mut Tx,
    c: &change::Change<'_>,
    p: &Prepared,
    i: &Issue,
    reason: &str,
) -> Result<Value, Problem> {
    let id = p.link["id"].as_str();
    let new:Option<String>=sqlx::query_scalar("INSERT INTO tracker_conflicts(tenant_id,company_id,link_id,task_id,reason,local_snapshot,external_snapshot,detected_by)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::jsonb,$7::text::jsonb,$8::text::uuid)
        ON CONFLICT (tenant_id,link_id) WHERE status='open' DO NOTHING RETURNING id::text")
        .bind(c.tenant).bind(&p.company).bind(id).bind(&p.task).bind(reason).bind(json!({"title":p.title,"body":p.description,"state":p.state,"version":p.version}).to_string())
        .bind(json!({"title":projection::clip(&i.title,1000),"body":projection::clip(&i.body,10000),"state":i.state,"updatedAt":i.updated_at}).to_string()).bind(c.user).fetch_optional(&mut **tx).await?;
    let conflict_id = match new {
        Some(cid) => {
            audit_as(
                tx,
                c,
                p.actor,
                "tracker_link.conflict",
                "TrackerConflictDetected",
                json!({"linkId":id,"conflictId":cid,"reason":reason}),
            )
            .await?;
            cid
        }
        None => sqlx::query_scalar(
            "SELECT id::text FROM tracker_conflicts WHERE link_id=$1::text::uuid AND status='open'",
        )
        .bind(id)
        .fetch_one(&mut **tx)
        .await?,
    };
    sqlx::query("UPDATE tracker_links SET last_synced_at=date_trunc('milliseconds',clock_timestamp()),last_sync_status='conflict',last_sync_error=NULL,needs_sync=false WHERE id=$1::text::uuid").bind(id).execute(&mut **tx).await?;
    conflict(tx, &conflict_id).await
}
