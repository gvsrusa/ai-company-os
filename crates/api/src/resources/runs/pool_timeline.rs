//! ADR-0196: the phases of a run's private pool jobs, read from durable records only (so the
//! path can be reconstructed after any restart). Lease ids are never exposed: the job id and
//! attempt are the stable effect id.
use super::super::Tx;
use crate::http::Problem;
use serde_json::{Value, json};
use sqlx::Row;

const MAX_JOBS: usize = 50;
const MAX_PHASES: usize = 2000;

pub(super) async fn read(tx: &mut Tx, tenant: &str, run: &str) -> Result<Value, Problem> {
    let correlation: Option<String> = sqlx::query_scalar(
        "SELECT correlation_id::text FROM agent_runs WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid",
    )
    .bind(tenant)
    .bind(run)
    .fetch_one(&mut **tx)
    .await?;
    let jobs: Vec<(String, i32, String, String, i32)> = sqlx::query_as(
        "SELECT id::text,seq,kind,status,attempts FROM pool_jobs WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid ORDER BY seq,created_at,id",
    )
    .bind(tenant)
    .bind(run)
    .fetch_all(&mut **tx)
    .await?;
    let job_count = jobs.len();
    let shown: Vec<_> = jobs.into_iter().take(MAX_JOBS).collect();
    let ids: Vec<&str> = shown.iter().map(|j| j.0.as_str()).collect();
    let rows = sqlx::query(
        r#"SELECT p.job_id::text AS job_id,p.phase,p.attempt,p.observer,p.source,p.duration_ms,p.detail,p.polls,
           p.correlation_id::text AS correlation_id,
           to_char(p.at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
           to_char(p.worker_reported_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS worker_at
           FROM pool_job_phases p
           WHERE p.tenant_id=$1::text::uuid AND p.run_id=$2::text::uuid AND p.job_id=ANY($3::text[]::uuid[])
           ORDER BY p.job_id,p.at,p.id LIMIT $4"#,
    )
    .bind(tenant)
    .bind(run)
    .bind(&ids)
    .bind((MAX_PHASES + 1) as i64)
    .fetch_all(&mut **tx)
    .await?;
    let truncated = job_count > MAX_JOBS || rows.len() > MAX_PHASES;
    let mut phases: std::collections::HashMap<String, Vec<Value>> = Default::default();
    for r in rows.iter().take(MAX_PHASES) {
        phases.entry(r.try_get("job_id")?).or_default().push(json!({
            "phase":r.try_get::<&str,_>("phase")?,
            "attempt":r.try_get::<Option<i32>,_>("attempt")?,
            "at":r.try_get::<&str,_>("at")?,
            "observer":r.try_get::<&str,_>("observer")?,
            "source":r.try_get::<&str,_>("source")?,
            "durationMs":r.try_get::<Option<i64>,_>("duration_ms")?,
            "workerReportedAt":r.try_get::<Option<&str>,_>("worker_at")?,
            "detail":r.try_get::<Option<&str>,_>("detail")?,
            "polls":r.try_get::<Option<i32>,_>("polls")?,
            "correlationId":r.try_get::<Option<&str>,_>("correlation_id")?,
        }));
    }
    let mut out = Vec::with_capacity(shown.len());
    for (id, seq, kind, status, attempts) in shown {
        let list = phases.remove(&id).unwrap_or_default();
        let total = |names: &[&str]| -> Option<i64> {
            let mut found = false;
            let mut sum = 0i64;
            for p in &list {
                if names.contains(&p["phase"].as_str().unwrap_or(""))
                    && let Some(ms) = p["durationMs"].as_i64()
                {
                    found = true;
                    sum += ms;
                }
            }
            found.then_some(sum)
        };
        out.push(json!({
            "jobId":id,"seq":seq,"kind":kind,"status":status,"attempts":attempts,
            "historyComplete":list.iter().any(|p| p["phase"]=="queued"),
            "waits":{
                "pickupMs":total(&["leased","pickup_timeout"]),
                "leaseHeldMs":total(&["completed","failed","cancelled","lease_ran_out"]),
                "observationLagMs":total(&["observed"]),
            },
            "phases":list
        }));
    }
    Ok(json!({
        "runId":run,"correlationId":correlation,"jobs":out,"jobCount":job_count,"truncated":truncated
    }))
}
