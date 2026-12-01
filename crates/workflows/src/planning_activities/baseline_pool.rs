use super::{
    ActivityContext, ActivityError, PlanningActivities, Tx, WorkEnvelope, baseline, rejected, text,
};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

async fn available(app: &PlanningActivities, tx: &mut Tx, id: &str) -> Result<(), ActivityError> {
    if !app.host.pools_enabled {
        return Err(rejected(
            "PoolUnavailable",
            "private worker pools are disabled on this deployment",
        ));
    }
    let online=sqlx::query_scalar::<_,bool>("SELECT coalesce(last_seen_at > now()-interval '120 seconds',false) FROM worker_pools WHERE id=$1::text::uuid AND status='active'")
        .bind(id).fetch_optional(&mut **tx).await?;
    match online {
        None => Err(rejected(
            "PoolUnavailable",
            "the private worker pool was revoked",
        )),
        Some(false) => Err(rejected(
            "PoolOffline",
            "pool_offline: the private worker pool has not been seen recently",
        )),
        Some(true) => Ok(()),
    }
}
fn decode(result: &Value, runner: &str) -> Result<Option<Value>, ActivityError> {
    let invalid = || {
        rejected(
            "PoolInvalid",
            "the private worker pool returned an invalid baseline result",
        )
    };
    let size = result.as_object().map_or(0, |v| v.len());
    if result["status"] == "unsupported"
        && size == 2
        && matches!(
            result["runner"].as_str(),
            Some("python_unittest" | "node_test")
        )
    {
        return if result["runner"] == runner {
            Ok(None)
        } else {
            Err(rejected(
                "PoolInvalid",
                "the private worker pool answered for another test runner",
            ))
        };
    }
    let sandbox = &result["sandbox"];
    if result["status"] != "tested"
        || size != 3
        || !text(result, "tarballSha256")
            .strip_prefix("sha256:")
            .is_some_and(|s| {
                s.len() == 64
                    && s.bytes()
                        .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            })
        // ADR-0204: a worker that reports its runtime components adds `runtime`.
        || !sandbox.as_object().is_some_and(|s| {
            s.contains_key("exitCode")
                && (s.len() == 5
                    || s.len() == 6
                        && s["runtime"]["components"].is_array()
                        && s["runtime"].as_object().is_some_and(|r| r.len() == 1))
        })
        || !(sandbox["exitCode"].is_i64() || sandbox["exitCode"].is_null())
        || !sandbox["durationMs"]
            .as_u64()
            .is_some_and(|n| n <= 100_000_000)
        || !sandbox["timedOut"].is_boolean()
        || ["stdout", "stderr"].iter().any(|k| {
            !sandbox[k]
                .as_str()
                .is_some_and(|v| v.encode_utf16().count() <= 200_000)
        })
    {
        return Err(invalid());
    }
    Ok(Some(sandbox.clone()))
}
pub(super) async fn run(
    app: &PlanningActivities,
    ctx: &ActivityContext,
    scope: &WorkEnvelope,
    check: &Value,
    profile: &Value,
) -> Result<Option<Value>, ActivityError> {
    let pool = check["worker_pool_id"]
        .as_str()
        .ok_or_else(|| rejected("PoolUnavailable", "the check names no private worker pool"))?;
    let mut tx = app.host.transaction(scope).await?;
    let conn = baseline::connection(&mut tx, check).await?;
    available(app, &mut tx, pool).await?;
    let input = json!({"repo":{"tenantId":scope.tenant_id,"runId":scope.run_id,"owner":check["owner_name"],"name":check["repo_name"],"credentialRef":conn["credential"]},"commitSha":check["commit_sha"],"testProfile":profile});
    if input.to_string().len() > 1_048_576 {
        return Err(rejected(
            "PoolJobTooLarge",
            "the pool job input is too large",
        ));
    }
    sqlx::query("UPDATE pool_jobs SET status='cancelled',lease_expires_at=NULL,finished_at=now() WHERE baseline_check_id=$1::text::uuid AND status IN ('queued','leased')").bind(&scope.run_id).execute(&mut *tx).await?;
    let id=sqlx::query_scalar::<_,String>("INSERT INTO pool_jobs(tenant_id,company_id,pool_id,baseline_check_id,seq,kind,input) VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,0,'baseline_tests',$5) RETURNING id::text")
        .bind(&scope.tenant_id).bind(text(check,"company_id")).bind(pool).bind(&scope.run_id).bind(input).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    let wait=async{
        let mut queued=Instant::now();
        loop{
            ctx.record_heartbeat(()).await?;
            let mut tx=app.host.transaction(scope).await?;
            for sql in [
                "UPDATE pool_jobs SET status='expired',lease_expires_at=NULL,finished_at=now(),error_type='PoolJobExpired',error_message='the private worker pool leased the job 3 times without returning a result' WHERE id=$1::text::uuid AND status='leased' AND lease_expires_at<=now() AND attempts>=3",
                "UPDATE pool_jobs SET status='expired',lease_expires_at=NULL,finished_at=now(),error_type='BaselineCheckDeadlinePassed',error_message='the check''s time limit ended before the private worker pool finished it' WHERE id=$1::text::uuid AND deadline_at<=clock_timestamp() AND (status='queued' OR (status='leased' AND lease_expires_at<=now()))",
                "UPDATE pool_jobs SET status='queued',lease_expires_at=NULL WHERE id=$1::text::uuid AND status='leased' AND lease_expires_at<=now() AND attempts<3"
            ] {sqlx::query(sql).bind(&id).execute(&mut *tx).await?;}
            let job=sqlx::query_scalar::<_,Value>("SELECT jsonb_build_object('status',status,'result',result,'error',error_message) FROM pool_jobs WHERE id=$1::text::uuid").bind(&id).fetch_one(&mut *tx).await?;
            if matches!(job["status"].as_str(),Some("queued"|"leased")){available(app,&mut tx,pool).await?}
            tx.commit().await?;
            match text(&job,"status"){
                "completed"=>return decode(&job["result"],text(profile,"runner")),
                "leased"=>queued=Instant::now(),
                "queued" if queued.elapsed()>Duration::from_secs(app.host.pickup_seconds)=>return Err(rejected("PoolOffline",format!("pool_offline: no private worker of the pool leased the check within {} seconds",app.host.pickup_seconds))),
                "queued"=>(),
                status=>return Err(rejected("PoolJobFailed",format!("the private worker pool did not run the check ({status}): {}",job["error"].as_str().unwrap_or("no reason given")))),
            }
            tokio::select!{_=ctx.cancelled()=>return Err(ActivityError::cancelled()),_=tokio::time::sleep(Duration::from_millis(500))=>()}
        }
    }.await;
    if wait.is_err() {
        let cancel = async {
            let mut tx = app.host.transaction(scope).await?;
            sqlx::query("UPDATE pool_jobs SET status='cancelled',lease_expires_at=NULL,finished_at=now() WHERE id=$1::text::uuid AND status IN ('queued','leased')").bind(&id).execute(&mut *tx).await?;
            tx.commit().await
        };
        if cancel.await.is_err() {
            eprintln!("Failed to cancel incomplete baseline job {id}")
        }
    }
    wait
}
