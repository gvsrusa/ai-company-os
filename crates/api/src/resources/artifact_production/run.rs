//! One production attempt (ADR-0238), leased, executed and completed under a fence.
//!
//! 1. Lease (own transaction, committed): a queued job, or one whose lease expired (its open
//!    dispatch is recorded `lost`), takes the next attempt with a fresh lease owner and expiry. The
//!    job row is locked, so concurrent requests lease at most one attempt. Every pinned input is
//!    re-read and re-hashed here; a changed input fails the job (`input_changed`).
//! 2. Produce (no transaction): the spreadsheet lane runs on a blocking thread under the job's
//!    timeout. It opens no file, process or connection.
//! 3. Complete (own transaction): accepted only while this attempt still holds the live lease;
//!    otherwise the attempt is recorded `superseded` and its result discarded, so a late or
//!    duplicate completion cannot add a second output. Outputs, then the validator's receipt, are
//!    recorded; a validated workbook is offered as task evidence.
use super::super::artifact_derivatives::source::digest;
use super::request::{SpreadsheetIn, limits_of, spec_of};
use super::spreadsheet::{CSV_MIME, PRODUCER_BUILD, XLSX_MIME, producer, validator};
use super::*;

pub(super) struct Leased {
    pub(super) company: String,
    pub(super) attempt: i32,
    pub(super) owner: String,
    pub(super) spec_json: String,
    pub(super) limits: String,
    pub(super) source: Vec<u8>,
}

/// Run the next attempt of `job` if it is waiting for a worker; false when it is not.
pub(super) async fn attempt(app: &App, headers: &HeaderMap, task: &str, job: &str) -> Result<bool, Problem> {
    if super::word::run::owns(app, headers, task, job).await? { return super::word::run::attempt(app, headers, task, job).await; }
    if let Some(ran) = super::decks::flow::attempt_if_deck(app, headers, task, job).await? {
        return Ok(ran);
    }
    let Some(l) = lease(app, headers, task, job).await? else {
        return Ok(false);
    };
    if let Some(spec) = super::conversion::stored_spec(&l.spec_json) {
        return super::conversion::attempt(app, headers, task, job, l, spec).await;
    }
    let si: SpreadsheetIn = serde_json::from_str(&l.spec_json).map_err(|_| Problem::Internal)?;
    let spec = spec_of(&si).map_err(|_| Problem::Internal)?;
    let limits_in: super::request::LimitsIn = serde_json::from_str(&l.limits).map_err(|_| Problem::Internal)?;
    let limits = limits_of(Some(&limits_in));
    let source = l.source.clone();
    let spec2 = spec.clone();
    let work = tokio::task::spawn_blocking(move || {
        let produced = producer::produce(&source, &spec2, &limits);
        let validation = produced
            .as_ref()
            .ok()
            .map(|p| validator::validate(&source, &spec2, &p.workbook, p.csv.as_deref()));
        (produced, validation)
    });
    let outcome = match tokio::time::timeout(std::time::Duration::from_secs(u64::from(limits.timeout_seconds)), work).await {
        Ok(Ok(r)) => Some(r),
        _ => None,
    };
    complete(app, headers, task, job, &l, outcome).await?;
    Ok(true)
}

pub(super) async fn lease(app: &App, headers: &HeaderMap, task: &str, job: &str) -> Result<Option<Leased>, Problem> {
    let mut ctx = scope(app, headers, None, "task.write").await?;
    let row: Option<(String, String, i32, bool, String, String, i32)> = sqlx::query_as(
        "SELECT company_id::text,state,attempt,coalesce(state='leased' AND lease_expires_at<now(),false),spec::text,limits::text,
                (limits->>'timeoutSeconds')::int
           FROM artifact_production_jobs
          WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid AND task_id=$3::text::uuid FOR UPDATE",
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
    // The lease covers the producer's timeout plus time to record the result.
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
    // Re-read and re-hash every pinned input on the worker.
    let inputs: Vec<(String, Option<Vec<u8>>)> = sqlx::query_as(
        "SELECT i.sha256,a.bytes FROM artifact_production_inputs i
           LEFT JOIN artifacts a ON a.tenant_id=i.tenant_id AND a.id=i.artifact_id
          WHERE i.tenant_id=$1::text::uuid AND i.job_id=$2::text::uuid ORDER BY i.ordinal",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let intact = !inputs.is_empty()
        && inputs.iter().all(|(sha, b)| b.as_deref().is_some_and(|b| digest(b) == *sha));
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
    let source = inputs.into_iter().next().and_then(|(_, b)| b).ok_or(Problem::Internal)?;
    Ok(Some(Leased {
        company,
        attempt: next,
        owner,
        spec_json,
        limits,
        source,
    }))
}

pub(super) async fn fail(ctx: &mut TenantScope, job: &str, attempt: i32, reason: &str, detail: &str) -> Result<(), Problem> {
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

type Outcome = (Result<producer::Produced, producer::Refusal>, Option<validator::Validation>);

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
    let (produced, validation) = match outcome {
        None => {
            fail(&mut ctx, job, l.attempt, "timed_out", "The producer did not finish within the job's time limit.").await?;
            ctx.tx.commit().await?;
            return Ok(());
        }
        Some((Err(r), _)) => {
            fail(&mut ctx, job, l.attempt, r.reason, &r.detail).await?;
            ctx.tx.commit().await?;
            return Ok(());
        }
        Some((Ok(p), v)) => (p, v.ok_or(Problem::Internal)?),
    };
    let mut files = vec![("workbook", XLSX_MIME, digest(&produced.workbook), produced.workbook.clone())];
    if let Some(csv) = &produced.csv {
        files.push(("workbook_csv", CSV_MIME, digest(csv), csv.clone()));
    }
    let summary = json!({"rowsIn":produced.rows_in,"duplicatesRemoved":produced.duplicates_removed,
        "rowsOut":produced.rows_out,"groups":produced.groups.len(),
        "total":producer::decimal(produced.total, spec_decimals(&l.spec_json))});
    let mut workbook_output: Option<(String, String, String)> = None;
    for (kind, mime, sha, bytes) in files {
        let artifact: String = sqlx::query_scalar(
            "INSERT INTO artifacts (tenant_id,company_id,kind,content_type,sha256,size_bytes,bytes)
             VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7) RETURNING id::text",
        )
        .bind(&ctx.tenant)
        .bind(&l.company)
        .bind(kind)
        .bind(mime)
        .bind(&sha)
        .bind(bytes.len() as i32)
        .bind(&bytes)
        .fetch_one(&mut *ctx.tx)
        .await?;
        let role = if kind == "workbook" { "workbook" } else { "csv" };
        let loss: Vec<String> = if role == "csv" {
            produced.csv_loss.iter().map(|s| (*s).to_owned()).collect()
        } else {
            vec![]
        };
        let output: String = sqlx::query_scalar(
            "INSERT INTO artifact_production_outputs
                    (tenant_id,company_id,job_id,attempt,role,artifact_id,sha256,size_bytes,mime,producer_build,
                     conversion_loss,summary)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::uuid,$7,$8,$9,$10,$11,$12::jsonb)
             RETURNING id::text",
        )
        .bind(&ctx.tenant)
        .bind(&l.company)
        .bind(job)
        .bind(l.attempt)
        .bind(role)
        .bind(&artifact)
        .bind(&sha)
        .bind(bytes.len() as i32)
        .bind(mime)
        .bind(PRODUCER_BUILD)
        .bind(&loss)
        .bind(if role == "workbook" { summary.to_string() } else { "{}".to_owned() })
        .fetch_one(&mut *ctx.tx)
        .await?;
        if role == "workbook" {
            workbook_output = Some((output, sha, artifact));
        }
    }
    let (output, sha, artifact) = workbook_output.ok_or(Problem::Internal)?;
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
    .bind(super::spreadsheet::VALIDATOR_BUILD)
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
        // Offer the verified revision through the existing evidence review (a proposed citation).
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
        .bind(json!({"jobId":job,"validation":"passed","validator":super::spreadsheet::VALIDATOR_BUILD,
            "producer":PRODUCER_BUILD}).to_string())
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
    }
    ctx.tx.commit().await?;
    Ok(())
}

fn spec_decimals(spec: &str) -> u32 {
    serde_json::from_str::<Value>(spec)
        .ok()
        .and_then(|v| v["decimals"].as_u64())
        .unwrap_or(2) as u32
}
