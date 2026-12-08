//! One image production attempt, leased, executed and completed under the 23a fence.
//!
//! The lease, lost-worker and superseded rules are the shared job's (ADR-0238): a queued job, or
//! one whose lease expired, takes the next attempt; every pinned input is re-read and re-hashed;
//! only the attempt holding the live lease completes. Two image-specific rules are added:
//!
//! - The batch is all-or-nothing. Every item is produced and validated on a blocking thread under
//!   the job's timeout; if any item cannot be produced nothing is recorded and the failure names
//!   the item. Each produced item is one identified output (role `image`, ordinal and key
//!   `item-N`) with its own validation bound to its digest.
//! - A task that closed (cancelled, failed or accepted) stops the job at lease and again at
//!   completion, so an attempt that was running when the task was cancelled records nothing.
use super::super::super::artifact_derivatives::source::digest;
use super::plan::{ImageSpecIn, LimitsIn, describe, limits_of, steps_of};
use super::producer::{self, ImageLimits, Steps};
use super::validator::{self, Validation};
use super::*;

struct Leased {
    company: String,
    attempt: i32,
    owner: String,
    spec: ImageSpecIn,
    limits: ImageLimits,
    sources: Vec<(String, Vec<u8>)>,
}

/// Run the next attempt of an image job if it is waiting for a worker; false when it is not.
pub(in crate::resources) async fn attempt(app: &App, headers: &HeaderMap, task: &str, job: &str) -> Result<bool, Problem> {
    let Some(l) = lease(app, headers, task, job).await? else {
        return Ok(false);
    };
    let steps = steps_of(&l.spec).ok_or(Problem::Internal)?;
    let expected = l.spec.expected.as_ref().map(|d| (d.width, d.height));
    let (sources, limits) = (l.sources.clone(), l.limits);
    let work = tokio::task::spawn_blocking(move || produce_all(&sources, &steps, expected, &limits));
    let outcome = match tokio::time::timeout(std::time::Duration::from_secs(u64::from(limits.timeout_seconds)), work).await {
        Ok(Ok(r)) => Some(r),
        _ => None,
    };
    complete(app, headers, task, job, &l, &steps, outcome).await?;
    Ok(true)
}

type Item = (producer::Produced, Validation);

fn produce_all(
    sources: &[(String, Vec<u8>)],
    steps: &Steps,
    expected: Option<(u32, u32)>,
    l: &ImageLimits,
) -> Result<Vec<Item>, producer::Refusal> {
    let mut out = Vec::new();
    for (i, (sha, bytes)) in sources.iter().enumerate() {
        let p = producer::produce(bytes, steps, l).map_err(|r| producer::Refusal {
            reason: r.reason,
            detail: format!("Item {}: {}", i + 1, r.detail),
        })?;
        let v = validator::validate(bytes, sha, steps, expected, &p.bytes, l.max_output_bytes, l.max_pixels);
        out.push((p, v));
    }
    Ok(out)
}

async fn task_closed(ctx: &mut TenantScope, task: &str) -> Result<Option<String>, Problem> {
    let state: Option<String> = sqlx::query_scalar("SELECT state FROM tasks WHERE id=$1::text::uuid AND tenant_id=$2::text::uuid")
        .bind(task)
        .bind(&ctx.tenant)
        .fetch_optional(&mut *ctx.tx)
        .await?;
    Ok(state.filter(|s| matches!(s.as_str(), "accepted" | "cancelled" | "failed")))
}

async fn lease(app: &App, headers: &HeaderMap, task: &str, job: &str) -> Result<Option<Leased>, Problem> {
    let mut ctx = scope(app, headers, None, "task.write").await?;
    let row: Option<(String, String, i32, bool, String, String)> = sqlx::query_as(
        "SELECT company_id::text,state,attempt,coalesce(state='leased' AND lease_expires_at<now(),false),spec::text,limits::text
           FROM artifact_production_jobs
          WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid AND task_id=$3::text::uuid AND format='image' FOR UPDATE",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .bind(task)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let (company, state, attempt, lost, spec_json, limits_json) = row.ok_or(Problem::Missing)?;
    if !(state == "queued" || lost) {
        return Ok(None);
    }
    if attempt >= 20 {
        return Err(Problem::CodedConflict(
            "artifact_production_inactive",
            "This job reached its attempt limit; confirm a new job instead.".into(),
            None,
        ));
    }
    let spec: ImageSpecIn = serde_json::from_str(&spec_json).map_err(|_| Problem::Internal)?;
    let limits_in: LimitsIn = serde_json::from_str(&limits_json).map_err(|_| Problem::Internal)?;
    let limits = limits_of(Some(&limits_in));
    if lost {
        sqlx::query(
            "UPDATE artifact_production_dispatches SET outcome='lost',finished_at=now()
              WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid AND attempt=$3 AND outcome IS NULL",
        )
        .bind(&ctx.tenant)
        .bind(job)
        .bind(attempt)
        .execute(&mut *ctx.tx)
        .await?;
    }
    let next = attempt + 1;
    let owner = format!("api:{}", uuid::Uuid::new_v4());
    let seconds = limits.timeout_seconds.max(1) + 30;
    sqlx::query(
        "UPDATE artifact_production_jobs SET state='leased',attempt=$3,lease_owner=$4,
                lease_expires_at=now()+make_interval(secs=>$5)
          WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .bind(next)
    .bind(&owner)
    .bind(f64::from(seconds))
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "INSERT INTO artifact_production_dispatches (tenant_id,company_id,job_id,attempt,lease_owner,lease_expires_at)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,now()+make_interval(secs=>$6))",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(job)
    .bind(next)
    .bind(&owner)
    .bind(f64::from(seconds))
    .execute(&mut *ctx.tx)
    .await?;
    if let Some(s) = task_closed(&mut ctx, task).await? {
        fail(&mut ctx, job, next, "task_closed", &format!("The task was {s} before this attempt ran; nothing was produced.")).await?;
        ctx.tx.commit().await?;
        return Ok(None);
    }
    let inputs: Vec<(String, Option<Vec<u8>>)> = sqlx::query_as(
        "SELECT i.sha256,a.bytes FROM artifact_production_inputs i
           LEFT JOIN artifacts a ON a.tenant_id=i.tenant_id AND a.id=i.artifact_id
          WHERE i.tenant_id=$1::text::uuid AND i.job_id=$2::text::uuid ORDER BY i.ordinal",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let changed = inputs
        .iter()
        .position(|(sha, b)| !b.as_deref().is_some_and(|b| digest(b) == *sha));
    if inputs.is_empty() || changed.is_some() {
        let detail = format!(
            "Item {}: the pinned input's bytes no longer match the digest recorded when the job was confirmed.",
            changed.map_or(1, |i| i + 1)
        );
        fail(&mut ctx, job, next, "input_changed", &detail).await?;
        ctx.tx.commit().await?;
        return Ok(None);
    }
    sqlx::query(
        "UPDATE artifact_production_dispatches SET inputs_rehashed=true
          WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid AND attempt=$3",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .bind(next)
    .execute(&mut *ctx.tx)
    .await?;
    ctx.tx.commit().await?;
    let sources = inputs.into_iter().map(|(sha, b)| (sha, b.unwrap_or_default())).collect();
    Ok(Some(Leased { company, attempt: next, owner, spec, limits, sources }))
}

async fn fail(ctx: &mut TenantScope, job: &str, attempt: i32, reason: &str, detail: &str) -> Result<(), Problem> {
    let detail: String = detail.chars().take(1000).collect();
    sqlx::query(
        "UPDATE artifact_production_jobs SET state='production_failed',lease_owner=NULL,lease_expires_at=NULL,
                failure_reason=$3,failure_detail=$4,completed_at=now()
          WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .bind(reason)
    .bind(&detail)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE artifact_production_dispatches SET outcome='failed',finished_at=now()
          WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid AND attempt=$3 AND outcome IS NULL",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .bind(attempt)
    .execute(&mut *ctx.tx)
    .await?;
    Ok(())
}

async fn complete(
    app: &App,
    headers: &HeaderMap,
    task: &str,
    job: &str,
    l: &Leased,
    steps: &Steps,
    outcome: Option<Result<Vec<Item>, producer::Refusal>>,
) -> Result<(), Problem> {
    let mut ctx = scope(app, headers, None, "task.write").await?;
    // The fence: only the attempt holding the live lease may complete the job.
    let holds: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM artifact_production_jobs
          WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid AND state='leased' AND attempt=$3
            AND lease_owner=$4 AND lease_expires_at>=now() FOR UPDATE",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .bind(l.attempt)
    .bind(&l.owner)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if holds.is_none() {
        sqlx::query(
            "UPDATE artifact_production_dispatches SET outcome='superseded',finished_at=now()
              WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid AND attempt=$3 AND outcome IS NULL",
        )
        .bind(&ctx.tenant)
        .bind(job)
        .bind(l.attempt)
        .execute(&mut *ctx.tx)
        .await?;
        ctx.tx.commit().await?;
        return Ok(());
    }
    if let Some(s) = task_closed(&mut ctx, task).await? {
        fail(&mut ctx, job, l.attempt, "task_closed", &format!("The task was {s} while this attempt ran; what it produced was discarded.")).await?;
        ctx.tx.commit().await?;
        return Ok(());
    }
    let items = match outcome {
        None => {
            fail(&mut ctx, job, l.attempt, "timed_out", "The batch did not finish within the job's time limit; nothing was kept.").await?;
            ctx.tx.commit().await?;
            return Ok(());
        }
        Some(Err(r)) => {
            fail(&mut ctx, job, l.attempt, r.reason, &r.detail).await?;
            ctx.tx.commit().await?;
            return Ok(());
        }
        Some(Ok(items)) => items,
    };
    let lineage = describe(steps);
    let all_passed = items.iter().all(|(_, v)| v.passed);
    let mut evidence = Vec::new();
    for (i, (p, v)) in items.iter().enumerate() {
        let sha = digest(&p.bytes);
        let mime = p.format.mime();
        let artifact: String = sqlx::query_scalar(
            "INSERT INTO artifacts (tenant_id,company_id,kind,content_type,sha256,size_bytes,bytes)
             VALUES ($1::text::uuid,$2::text::uuid,'production_image',$3,$4,$5,$6) RETURNING id::text",
        )
        .bind(&ctx.tenant)
        .bind(&l.company)
        .bind(mime)
        .bind(&sha)
        .bind(p.bytes.len() as i32)
        .bind(&p.bytes)
        .fetch_one(&mut *ctx.tx)
        .await?;
        let summary = json!({"input":i,"sourceSha256":l.sources[i].0,"operation":"process","steps":lineage,
            "width":p.width,"height":p.height,"format":p.format.name()});
        let output: String = sqlx::query_scalar(
            "INSERT INTO artifact_production_outputs
                    (tenant_id,company_id,job_id,attempt,role,ordinal,output_key,artifact_id,sha256,size_bytes,mime,
                     producer_build,losses,summary)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,'image',$5,$6,$7::text::uuid,$8,$9,$10,$11,$12::jsonb,$13::jsonb)
             RETURNING id::text",
        )
        .bind(&ctx.tenant)
        .bind(&l.company)
        .bind(job)
        .bind(l.attempt)
        .bind(i as i32)
        .bind(format!("item-{}", i + 1))
        .bind(&artifact)
        .bind(&sha)
        .bind(p.bytes.len() as i32)
        .bind(mime)
        .bind(PRODUCER_BUILD)
        .bind(json!(p.losses).to_string())
        .bind(summary.to_string())
        .fetch_one(&mut *ctx.tx)
        .await?;
        sqlx::query(
            "INSERT INTO artifact_production_validations
                    (tenant_id,company_id,job_id,output_id,output_sha256,validator_build,outcome,checks,expected)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8::jsonb,$9::jsonb)",
        )
        .bind(&ctx.tenant)
        .bind(&l.company)
        .bind(job)
        .bind(&output)
        .bind(&sha)
        .bind(VALIDATOR_BUILD)
        .bind(if v.passed { "passed" } else { "failed" })
        .bind(v.checks_json().to_string())
        .bind(json!({"width":p.width,"height":p.height,"format":p.format.name(),"sourceSha256":l.sources[i].0}).to_string())
        .execute(&mut *ctx.tx)
        .await?;
        evidence.push((artifact, sha, i));
    }
    sqlx::query(
        "UPDATE artifact_production_jobs SET state=$3,lease_owner=NULL,lease_expires_at=NULL,completed_at=now()
          WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .bind(if all_passed { "validated" } else { "validation_failed" })
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE artifact_production_dispatches SET outcome='completed',finished_at=now()
          WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid AND attempt=$3",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .bind(l.attempt)
    .execute(&mut *ctx.tx)
    .await?;
    if all_passed {
        // Each validated image is offered through the existing evidence review (a proposed
        // citation carrying its production provenance); producing it accepts nothing.
        for (artifact, sha, i) in evidence {
            sqlx::query(
                "INSERT INTO evidence_records (tenant_id,company_id,subject_type,subject_id,evidence_type,origin,
                                               artifact_uri,content_sha256,summary,verifier_id)
                 VALUES ($1::text::uuid,$2::text::uuid,'task',$3::text::uuid,'artifact_production',$4,$5,$6,$7::jsonb,$8::text::uuid)",
            )
            .bind(&ctx.tenant)
            .bind(&l.company)
            .bind(task)
            .bind(format!("artifact-production:{job}"))
            .bind(format!("artifact:{artifact}"))
            .bind(&sha)
            .bind(json!({"jobId":job,"item":i,"validation":"passed","validator":VALIDATOR_BUILD,
                "producer":PRODUCER_BUILD,"provenance":"production_image"}).to_string())
            .bind(&ctx.user)
            .execute(&mut *ctx.tx)
            .await?;
        }
    }
    ctx.tx.commit().await?;
    Ok(())
}
