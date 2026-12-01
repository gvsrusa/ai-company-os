use super::*;

pub(crate) async fn pass(app: &App) -> Result<usize, Problem> {
    Ok(run(app).await?["claimed"]
        .as_u64()
        .ok_or(Problem::Internal)? as usize)
}

pub(crate) async fn run(app: &App) -> Result<Value, Problem> {
    let mut counts = json!({"claimed":0,"synced":0,"skipped":0,"failed":0});
    if !aicos_authz::can("service", "tracker.sync") {
        return Ok(counts);
    }
    let claims=sqlx::query_as::<_,(String,String,String)>("SELECT tenant_id::text,link_id::text,claim_token::text FROM auth.claim_tracker_syncs(20,300)").fetch_all(&app.db).await?;
    for (tenant, link, token) in &claims {
        let outcome = match process(app, tenant, link, token).await {
            Ok(status) => status,
            Err(e) => {
                eprintln!(
                    "Scheduled tracker sync {link} failed ({})",
                    e.description().1
                );
                "failed"
            }
        };
        counts[outcome] = json!(counts[outcome].as_u64().unwrap_or_default() + 1);
    }
    counts["claimed"] = json!(claims.len());
    Ok(counts)
}
async fn process(
    app: &App,
    tenant: &str,
    link: &str,
    token: &str,
) -> Result<&'static str, Problem> {
    let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
    let due:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM tracker_links WHERE id=$1::text::uuid AND sync_claim_token=$2::text::uuid AND needs_sync)")
        .bind(link).bind(token).fetch_one(&mut *ctx.tx).await?;
    let id = RequestId(uuid::Uuid::new_v4().to_string());
    let result = if due {
        sync::sync_with(app, &id, ctx, link).await
    } else {
        ctx.tx.commit().await?;
        Ok(Value::Null)
    };
    let mut ctx = service_scope(app.db.begin().await?, tenant.to_owned()).await?;
    let success = match result {
        Ok(dto) => dto["outcome"] != "failed",
        Err(e) => {
            let detail = if matches!(e, Problem::Internal) {
                "The scheduled sync failed unexpectedly."
            } else {
                e.description().2
            };
            let detail = detail.chars().take(1000).collect::<String>();
            let task:Option<String>=sqlx::query_scalar("UPDATE tracker_links SET last_synced_at=clock_timestamp(),last_sync_status='failed',last_sync_error=$3 WHERE id=$1::text::uuid AND sync_claim_token=$2::text::uuid RETURNING task_id::text")
                .bind(link).bind(token).bind(&detail).fetch_optional(&mut *ctx.tx).await?;
            if let Some(task) = task {
                let change = change::Change {
                    tenant,
                    user: &ctx.user,
                    id: &id,
                    key: &task,
                    kind: "task",
                    version: 1,
                };
                audit_as(
                    &mut ctx.tx,
                    &change,
                    "service",
                    "tracker_link.sync_failed",
                    "TrackerSyncFailed",
                    json!({"linkId":link,"error":detail,"scheduled":true}),
                )
                .await?;
            }
            false
        }
    };
    sqlx::query("UPDATE tracker_links SET sync_claim_token=CASE WHEN $3 THEN NULL ELSE sync_claim_token END,
        sync_claimed_until=CASE WHEN $3 THEN NULL ELSE now()+make_interval(secs=>least(86400,900*(1<<least(sync_failures,7)))) END,
        sync_failures=CASE WHEN $3 THEN 0 ELSE sync_failures+1 END WHERE id=$1::text::uuid AND sync_claim_token=$2::text::uuid")
        .bind(link).bind(token).bind(success).execute(&mut *ctx.tx).await?;
    ctx.tx.commit().await?;
    Ok(if !due {
        "skipped"
    } else if success {
        "synced"
    } else {
        "failed"
    })
}
