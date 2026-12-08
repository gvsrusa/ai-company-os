//! One Word production attempt (ADR-0238 addendum), with the 23a lease and fence.
//!
//! 1. Lease (own transaction): a queued job, or one whose lease expired (its open dispatch is
//!    recorded `lost`), takes the next attempt under a fresh owner and expiry; the job row is
//!    locked so concurrent requests lease at most one attempt. Every pinned input (source and
//!    template) is re-read and re-hashed; a changed input fails the job (`input_changed`).
//! 2. Produce and validate (no transaction) on a blocking thread under the job's timeout.
//! 3. Complete (own transaction): only while this attempt holds the live lease; otherwise the
//!    attempt is `superseded` and its result discarded. The output, then the validator's receipt,
//!    are recorded; a validated document or form is offered as task evidence.
use super::super::super::artifact_derivatives::source::digest;
use super::request::{LimitsIn, WordIn, is_template, limits_of, spec_of};
use super::{PRODUCER_BUILD, VALIDATOR_BUILD, DOCX_MIME, producer, validator};
use crate::resources::*;

struct Leased {
    company: String,
    attempt: i32,
    owner: String,
    spec_json: String,
    limits: String,
    template: Option<Vec<u8>>,
    source: Option<(Vec<u8>, String)>,
}

/// Whether `job` (of `task`) is a Word job; false when it is not or cannot be seen.
pub(in crate::resources) async fn owns(app: &App, headers: &HeaderMap, task: &str, job: &str) -> Result<bool, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let format: Option<String> = sqlx::query_scalar(
        "SELECT format FROM artifact_production_jobs WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid AND task_id=$3::text::uuid",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .bind(task)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    ctx.tx.commit().await?;
    Ok(format.as_deref() == Some("docx"))
}

/// Run the next attempt of `job` if it is waiting for a worker; false when it is not.
pub(in crate::resources) async fn attempt(app: &App, headers: &HeaderMap, task: &str, job: &str) -> Result<bool, Problem> {
    let Some(l) = lease(app, headers, task, job).await? else {
        return Ok(false);
    };
    let wi: WordIn = serde_json::from_str(&l.spec_json).map_err(|_| Problem::Internal)?;
    let spec = spec_of(&wi).map_err(|_| Problem::Internal)?;
    let limits_in: LimitsIn = serde_json::from_str(&l.limits).map_err(|_| Problem::Internal)?;
    let limits = limits_of(Some(&limits_in));
    let template = l.template.clone();
    let source = l.source.clone();
    let work = tokio::task::spawn_blocking(move || {
        let produced = producer::produce(
            &spec,
            template.as_deref(),
            source.as_ref().map(|(b, m)| (b.as_slice(), m.as_str())),
            &limits,
        );
        let validation = produced.as_ref().ok().map(|p| {
            validator::validate(&spec, template.as_deref(), source.as_ref().map(|(b, _)| b.as_slice()), &p.docx)
        });
        (produced, validation, spec.kind)
    });
    let outcome = match tokio::time::timeout(std::time::Duration::from_secs(u64::from(limits.timeout_seconds)), work).await {
        Ok(Ok(r)) => Some(r),
        _ => None,
    };
    complete(app, headers, task, job, &l, outcome).await?;
    Ok(true)
}

async fn lease(app: &App, headers: &HeaderMap, task: &str, job: &str) -> Result<Option<Leased>, Problem> {
    let mut ctx = scope(app, headers, None, "task.write").await?;
    let row: Option<(String, String, i32, bool, String, String, i32)> = sqlx::query_as(
        "SELECT company_id::text,state,attempt,coalesce(state='leased' AND lease_expires_at<now(),false),spec::text,limits::text,
                (limits->>'timeoutSeconds')::int
           FROM artifact_production_jobs
          WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid AND task_id=$3::text::uuid AND format='docx' FOR UPDATE",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .bind(task)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let (company, state, attempt, lost, spec_json, limits, timeout) = row.ok_or(Problem::Missing)?;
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
    let seconds = timeout.max(1) + 30;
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
    let inputs: Vec<(String, String, Option<Vec<u8>>)> = sqlx::query_as(
        "SELECT i.sha256,i.mime,a.bytes FROM artifact_production_inputs i
           LEFT JOIN artifacts a ON a.tenant_id=i.tenant_id AND a.id=i.artifact_id
          WHERE i.tenant_id=$1::text::uuid AND i.job_id=$2::text::uuid ORDER BY i.ordinal",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let intact = !inputs.is_empty()
        && inputs.iter().all(|(sha, _, b)| b.as_deref().is_some_and(|b| digest(b) == *sha));
    if !intact {
        fail(&mut ctx, job, next, "input_changed", "A pinned input's bytes no longer match the digest recorded when the job was confirmed.").await?;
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
    let mut template = None;
    let mut source = None;
    for (_, mime, bytes) in inputs {
        let bytes = bytes.ok_or(Problem::Internal)?;
        if is_template(&mime) {
            template = Some(bytes);
        } else {
            source = Some((bytes, mime));
        }
    }
    Ok(Some(Leased {
        company,
        attempt: next,
        owner,
        spec_json,
        limits,
        template,
        source,
    }))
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

type Outcome = (
    Result<producer::Produced, producer::Refusal>,
    Option<validator::Validation>,
    super::DocKind,
);

async fn complete(
    app: &App,
    headers: &HeaderMap,
    task: &str,
    job: &str,
    l: &Leased,
    outcome: Option<Outcome>,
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
    let (produced, validation, kind) = match outcome {
        None => {
            fail(&mut ctx, job, l.attempt, "timed_out", "The producer did not finish within the job's time limit.").await?;
            ctx.tx.commit().await?;
            return Ok(());
        }
        Some((Err(r), _, _)) => {
            fail(&mut ctx, job, l.attempt, r.reason, &r.detail).await?;
            ctx.tx.commit().await?;
            return Ok(());
        }
        Some((Ok(p), v, k)) => (p, v.ok_or(Problem::Internal)?, k),
    };
    let role = kind.role();
    let sha = digest(&produced.docx);
    let artifact: String = sqlx::query_scalar(
        "INSERT INTO artifacts (tenant_id,company_id,kind,content_type,sha256,size_bytes,bytes)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7) RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&l.company)
    .bind(role)
    .bind(DOCX_MIME)
    .bind(&sha)
    .bind(produced.docx.len() as i32)
    .bind(&produced.docx)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let output: String = sqlx::query_scalar(
        "INSERT INTO artifact_production_outputs
                (tenant_id,company_id,job_id,attempt,role,artifact_id,sha256,size_bytes,mime,producer_build,
                 summary,ordinal,losses)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::uuid,$7,$8,$9,$10,$11::jsonb,0,$12::jsonb)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&l.company)
    .bind(job)
    .bind(l.attempt)
    .bind(role)
    .bind(&artifact)
    .bind(&sha)
    .bind(produced.docx.len() as i32)
    .bind(DOCX_MIME)
    .bind(PRODUCER_BUILD)
    .bind(produced.inventory.to_string())
    .bind(json!(produced.losses).to_string())
    .fetch_one(&mut *ctx.tx)
    .await?;
    let outcome = if validation.passed { "passed" } else { "failed" };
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
    .bind(outcome)
    .bind(validation.checks_json().to_string())
    .bind(validation.expected.as_ref().map(|e| e.json().to_string()))
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE artifact_production_jobs SET state=$3,lease_owner=NULL,lease_expires_at=NULL,completed_at=now()
          WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .bind(if validation.passed { "validated" } else { "validation_failed" })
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
    if validation.passed {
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
        .bind(json!({"jobId":job,"validation":"passed","validator":VALIDATOR_BUILD,"producer":PRODUCER_BUILD,"role":role}).to_string())
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
    }
    ctx.tx.commit().await?;
    Ok(())
}
