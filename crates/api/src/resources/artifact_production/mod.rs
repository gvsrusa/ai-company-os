//! Cowork 23a (ADR-0238): produce an editable workbook and independently validate it.
//!
//! The shared production-job interface: a job is previewed and confirmed against an authorized
//! task, criterion, pinned input revisions, employee/skill, execution location and limits
//! ([`request`]); it is then executed attempt by attempt under a lease ([`run`]) by the permitted
//! worker for its location. The only location qualified here is `platform_network_denied`: the
//! in-process spreadsheet lane ([`spreadsheet`]), which runs no process and opens no connection.
//! Inputs are re-read and re-hashed by the attempt; output bytes and their validation are recorded
//! separately; a validated workbook is offered through the existing evidence review as task
//! evidence. Reads of a job and its bytes go through the task, never the raw artifact route.
pub(in crate::resources) mod conversion;
pub(in crate::resources) mod decks;
pub(in crate::resources) mod image;
pub(in crate::resources) mod request;
pub(in crate::resources) mod run;
pub(in crate::resources) mod spreadsheet;
pub(in crate::resources) mod word;

use super::artifact_derivatives::source::digest;
use super::*;
use axum::extract::Request;
use axum::routing::{get, post};
use request::{parse_body, plan};
use spreadsheet::{CSV_MIME, PRODUCER_BUILD, VALIDATOR_BUILD, XLSX_MIME};

pub fn router() -> axum::Router<App> {
    axum::Router::new()
        .route(
            "/v1/tasks/{task_id}/artifact-productions/preview",
            post(preview),
        )
        .route(
            "/v1/tasks/{task_id}/artifact-productions",
            get(list).post(confirm),
        )
        .route(
            "/v1/tasks/{task_id}/artifact-productions/{job_id}",
            get(one),
        )
        .route(
            "/v1/tasks/{task_id}/artifact-productions/{job_id}/attempts",
            post(retry),
        )
        .route(
            "/v1/tasks/{task_id}/artifact-productions/{job_id}/outputs/{role}",
            get(download),
        )
        .route("/v1/tasks/{task_id}/artifact-productions/image-operations", get(image::operations))
        .route("/v1/tasks/{task_id}/artifact-productions/{job_id}/outputs/{role}/{output_id}", get(image::download))
        .route(
            "/v1/tasks/{task_id}/artifact-productions/{job_id}/reader-receipts",
            post(receipt),
        )
}

const HEADERS: [(header::HeaderName, &str); 2] = [
    (header::CACHE_CONTROL, "no-store"),
    (
        header::CONTENT_SECURITY_POLICY,
        "default-src 'none'; sandbox",
    ),
];

macro_rules! ts {
    ($c:literal) => {
        concat!("to_char(", $c, " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")
    };
}

fn parse_json(s: &str) -> Result<Value, Problem> {
    serde_json::from_str(s).map_err(|_| Problem::Internal)
}

/// The job as the API presents it (`ArtifactProduction`), read in the caller's transaction.
pub(super) async fn job_dto(ctx: &mut TenantScope, task: &str, job: &str) -> Result<Value, Problem> {
    if image::is_image_job(ctx, task, job).await? {
        return image::job_dto(ctx, task, job).await;
    }
    if let Some(dto) = conversion::job_dto(ctx, task, job).await? {
        return Ok(dto);
    }
    if let Some(deck) = decks::flow::dto(ctx, task, job).await? {
        return Ok(deck);
    }
    let row = sqlx::query(concat!(
        "SELECT j.id::text,j.task_id::text,j.task_version,j.criterion_position,j.criterion,j.format,
                j.agent_id::text,a.name,j.skill_key,j.skill_version_id::text,j.location,j.producer_build,
                j.validator_build,j.limits::text,j.spec::text,j.preview_sha256,j.state,j.attempt,
                coalesce(j.state='leased' AND j.lease_expires_at<now(),false),
                j.failure_reason,j.failure_detail,",
        ts!("j.created_at"),
        ",",
        ts!("j.completed_at"),
        "
           FROM artifact_production_jobs j
           JOIN agents a ON a.tenant_id=j.tenant_id AND a.id=j.agent_id
          WHERE j.tenant_id=$1::text::uuid AND j.id=$2::text::uuid AND j.task_id=$3::text::uuid"
    ))
    .bind(&ctx.tenant)
    .bind(job)
    .bind(task)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    if row.try_get::<&str, _>(5)? == "docx" { return word::handlers::job_dto(ctx, task, job).await; }
    let state: String = row.try_get(16)?;
    let lost: bool = row.try_get(18)?;
    let inputs = sqlx::query(
        "SELECT evidence_id::text,source_kind,artifact_id::text,run_id::text,event_seq,path,sha256,mime,size_bytes
           FROM artifact_production_inputs WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid ORDER BY ordinal",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .fetch_all(&mut *ctx.tx)
    .await?
    .iter()
    .map(|r| {
        Ok(json!({"evidenceId":r.try_get::<String,_>(0)?,"source":{"kind":r.try_get::<String,_>(1)?,
            "artifactId":r.try_get::<String,_>(2)?,"runId":r.try_get::<Option<String>,_>(3)?,
            "seq":r.try_get::<Option<i32>,_>(4)?,"path":r.try_get::<Option<String>,_>(5)?,
            "sha256":r.try_get::<String,_>(6)?,"mime":r.try_get::<String,_>(7)?},
            "bytes":r.try_get::<i32,_>(8)?}))
    })
    .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let attempts = sqlx::query(concat!(
        "SELECT attempt,",
        ts!("leased_at"),
        ",",
        ts!("lease_expires_at"),
        ",inputs_rehashed,
                CASE WHEN outcome IS NULL AND lease_expires_at<now() THEN 'lost' ELSE outcome END,",
        ts!("finished_at"),
        "
           FROM artifact_production_dispatches WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid ORDER BY attempt"
    ))
    .bind(&ctx.tenant)
    .bind(job)
    .fetch_all(&mut *ctx.tx)
    .await?
    .iter()
    .map(|r| {
        Ok(json!({"attempt":r.try_get::<i32,_>(0)?,"leasedAt":r.try_get::<String,_>(1)?,
            "leaseExpiresAt":r.try_get::<String,_>(2)?,"inputsRehashed":r.try_get::<bool,_>(3)?,
            "outcome":r.try_get::<Option<String>,_>(4)?,"finishedAt":r.try_get::<Option<String>,_>(5)?}))
    })
    .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let mut summary = Value::Null;
    let mut workbook_sha: Option<String> = None;
    let outputs = sqlx::query(concat!(
        "SELECT role,sha256,size_bytes,mime,producer_build,conversion_loss,summary::text,attempt,",
        ts!("created_at"),
        "
           FROM artifact_production_outputs WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid
          ORDER BY role DESC"
    ))
    .bind(&ctx.tenant)
    .bind(job)
    .fetch_all(&mut *ctx.tx)
    .await?
    .iter()
    .map(|r| {
        let role: String = r.try_get(0)?;
        if role == "workbook" {
            summary = parse_json(r.try_get::<&str, _>(6)?).map_err(|_| sqlx::Error::Protocol("summary".into()))?;
            workbook_sha = Some(r.try_get(1)?);
        }
        Ok(json!({"role":role,"sha256":r.try_get::<String,_>(1)?,"bytes":r.try_get::<i32,_>(2)?,
            "mime":r.try_get::<String,_>(3)?,"producerBuild":r.try_get::<String,_>(4)?,
            "conversionLoss":r.try_get::<Vec<String>,_>(5)?,"attempt":r.try_get::<i32,_>(7)?,
            "createdAt":r.try_get::<String,_>(8)?}))
    })
    .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let validation = sqlx::query(concat!(
        "SELECT validator_build,outcome,checks::text,expected::text,output_sha256,",
        ts!("created_at"),
        "
           FROM artifact_production_validations WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid"
    ))
    .bind(&ctx.tenant)
    .bind(job)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .map(|r| {
        Ok::<_, sqlx::Error>(json!({"validatorBuild":r.try_get::<String,_>(0)?,"outcome":r.try_get::<String,_>(1)?,
            "checks":serde_json::from_str::<Value>(r.try_get::<&str,_>(2)?).unwrap_or(Value::Null),
            "expected":r.try_get::<Option<&str>,_>(3)?.and_then(|e| serde_json::from_str::<Value>(e).ok()),
            "outputSha256":r.try_get::<String,_>(4)?,"createdAt":r.try_get::<String,_>(5)?}))
    })
    .transpose()?;
    let receipts = sqlx::query(concat!(
        "SELECT r.id::text,r.reader,r.reader_version,r.output_sha256,r.outcome,r.mismatches::text,r.recalculated::text,
                r.edit_reopen::text,r.recorded_by::text,",
        ts!("r.created_at"),
        "
           FROM artifact_production_reader_receipts r
          WHERE r.tenant_id=$1::text::uuid AND r.job_id=$2::text::uuid ORDER BY r.created_at"
    ))
    .bind(&ctx.tenant)
    .bind(job)
    .fetch_all(&mut *ctx.tx)
    .await?
    .iter()
    .map(|r| {
        Ok(json!({"id":r.try_get::<String,_>(0)?,"reader":r.try_get::<String,_>(1)?,
            "readerVersion":r.try_get::<String,_>(2)?,"outputSha256":r.try_get::<String,_>(3)?,
            "outcome":r.try_get::<String,_>(4)?,
            "mismatches":serde_json::from_str::<Value>(r.try_get::<&str,_>(5)?).unwrap_or(Value::Null),
            "recalculated":serde_json::from_str::<Value>(r.try_get::<&str,_>(6)?).unwrap_or(Value::Null),
            "editReopen":serde_json::from_str::<Value>(r.try_get::<&str,_>(7)?).unwrap_or(Value::Null),
            "recordedBy":r.try_get::<String,_>(8)?,"recordedAt":r.try_get::<String,_>(9)?}))
    })
    .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let accepted = receipts.iter().any(|r| {
        r["outcome"] == "passed" && Some(r["outputSha256"].as_str().unwrap_or("")) == workbook_sha.as_deref()
    });
    let evidence: Option<String> = match &workbook_sha {
        None => None,
        Some(sha) => sqlx::query_scalar(
            "SELECT id::text FROM evidence_records WHERE tenant_id=$1::text::uuid AND subject_type='task'
               AND subject_id=$2::text::uuid AND evidence_type='artifact_production' AND origin=$3
               AND content_sha256=$4 ORDER BY created_at LIMIT 1",
        )
        .bind(&ctx.tenant)
        .bind(task)
        .bind(format!("artifact-production:{job}"))
        .bind(sha)
        .fetch_optional(&mut *ctx.tx)
        .await?,
    };
    let shown = if lost { "worker_lost" } else if state == "leased" { "producing" } else { state.as_str() };
    let skill: Option<String> = row.try_get(8)?;
    Ok(json!({
        "id":row.try_get::<String,_>(0)?,"taskId":row.try_get::<String,_>(1)?,
        "taskVersion":row.try_get::<i32,_>(2)?,
        "criterion":{"position":row.try_get::<i32,_>(3)?,"text":row.try_get::<String,_>(4)?},
        "format":row.try_get::<String,_>(5)?,
        "employee":{"id":row.try_get::<String,_>(6)?,"name":row.try_get::<String,_>(7)?},
        "skill":skill.map(|k| Ok::<_, sqlx::Error>(json!({"key":k,"versionId":row.try_get::<Option<String>,_>(9)?}))).transpose()?,
        "location":row.try_get::<String,_>(10)?,
        "producer":{"build":row.try_get::<String,_>(11)?,"writer":spreadsheet::WRITER},
        "validator":{"build":row.try_get::<String,_>(12)?},
        "limits":parse_json(row.try_get::<&str,_>(13)?)?,
        "spreadsheet":parse_json(row.try_get::<&str,_>(14)?)?,
        "previewSha256":row.try_get::<String,_>(15)?,
        "state":shown,"attempt":row.try_get::<i32,_>(17)?,
        "failure":row.try_get::<Option<String>,_>(19)?.map(|reason| Ok::<_, sqlx::Error>(json!({"reason":reason,"detail":row.try_get::<Option<String>,_>(20)?}))).transpose()?,
        "inputs":inputs,"attempts":attempts,"outputs":outputs,"summary":summary,
        "validation":validation,"readerReceipts":receipts,
        "independentlyAccepted":accepted,"evidenceId":evidence,
        "createdAt":row.try_get::<String,_>(21)?,"completedAt":row.try_get::<Option<String>,_>(22)?,
    }))
}

/// The request's headers and JSON object, taken before any await (a request is not `Sync`).
fn split(req: Request) -> (HeaderMap, Result<serde_json::Map<String, Value>, Problem>) {
    let obj = super::input::object(&req).cloned();
    (req.headers().clone(), obj)
}

async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    let (headers, obj) = split(req);
    if image::requested(&obj) {
        return image::preview(app, id, key, headers, obj).await;
    }
    if word::handlers::claims(&obj) { return word::handlers::preview(app, &id, key, headers, obj).await; }
    let result = async {
        if let Some(o) = obj.as_ref().ok().filter(|o| conversion::claims(o)) {
            return conversion::preview(&app, &headers, &key, o.clone()).await;
        }
        let mut ctx = scope(&app, &headers, None, "task.write").await?;
        let task = uuid_param("taskId", &key)?;
        let obj = obj?;
        if obj.contains_key("deck") {
            return decks::flow::preview(ctx, &task, &obj).await;
        }
        let r = parse_body(&obj, false)?;
        let p = plan(&mut ctx, &task, &r).await?;
        ctx.tx.commit().await?;
        let mut dto = p.preview;
        dto["previewSha256"] = json!(p.preview_sha256);
        Ok::<_, Problem>((HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

fn idempotency_key(headers: &HeaderMap) -> Result<String, Problem> {
    let key = headers
        .get("idempotency-key")
        .map(|v| v.to_str().unwrap_or(""))
        .ok_or_else(|| {
            Problem::InvalidInput(
                "Idempotency-Key is required to produce a workbook.",
                json!([{"path":"Idempotency-Key","message":"required"}]),
            )
        })?;
    if !(8..=128).contains(&key.len())
        || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    {
        return Err(Problem::InvalidInput(
            "Idempotency-Key must be 8-128 characters of [A-Za-z0-9._:-].",
            json!([{"path":"Idempotency-Key","message":"invalid format"}]),
        ));
    }
    Ok(key.to_owned())
}

/// Confirm a reviewed preview: record the job and its pinned inputs, then run its first attempt.
async fn confirm(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    let (headers, obj) = split(req);
    if image::requested(&obj) {
        return image::confirm(app, id, key, headers, obj).await;
    }
    if word::handlers::claims(&obj) { return word::handlers::confirm(app, &id, key, headers, obj).await; }
    let result = async {
        if let Some(o) = obj.as_ref().ok().filter(|o| conversion::claims(o)) {
            return conversion::confirm(&app, &headers, &key, o.clone()).await;
        }
        let mut ctx = scope(&app, &headers, None, "task.write").await?;
        let task = uuid_param("taskId", &key)?;
        let obj = obj?;
        if obj.contains_key("deck") {
            return decks::flow::confirm(&app, &headers, ctx, &task, &obj).await;
        }
        let idem = idempotency_key(&headers)?;
        let r = parse_body(&obj, true)?;
        let canonical = serde_json::to_string(&r).map_err(|_| Problem::Internal)?;
        let request_sha = digest(format!("{task}\n{canonical}").as_bytes());
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('artifact_production:' || $1 || ':' || $2, 0))")
            .bind(&ctx.user)
            .bind(&idem)
            .execute(&mut *ctx.tx)
            .await?;
        let prior: Option<(String, String, String)> = sqlx::query_as(
            "SELECT id::text,task_id::text,request_sha256 FROM artifact_production_jobs
              WHERE tenant_id=$1::text::uuid AND requested_by=$2::text::uuid AND idempotency_key=$3",
        )
        .bind(&ctx.tenant)
        .bind(&ctx.user)
        .bind(&idem)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        if let Some((job, job_task, hash)) = prior {
            if hash != request_sha || job_task != task {
                return Err(Problem::KeyReuse);
            }
            let dto = job_dto(&mut ctx, &task, &job).await?;
            ctx.tx.commit().await?;
            return Ok((axum::http::StatusCode::OK, HEADERS, Entity(dto)).into_response());
        }
        let p = plan(&mut ctx, &task, &r).await?;
        if Some(&p.preview_sha256) != r.preview_sha256.as_ref() {
            return Err(Problem::Refused(
                axum::http::StatusCode::PRECONDITION_FAILED,
                "artifact_production_preview_stale",
                "What would be produced changed since you reviewed it (inputs, employee, limits or checks). Nothing was produced; review the preview again.".into(),
            ));
        }
        let spec_json = serde_json::to_value(&r.spreadsheet).map_err(|_| Problem::Internal)?;
        let job: String = sqlx::query_scalar(
            "INSERT INTO artifact_production_jobs
                    (tenant_id,company_id,project_id,task_id,task_version,criterion_position,criterion,format,
                     agent_id,skill_key,skill_version_id,location,producer_build,validator_build,limits,spec,
                     preview_sha256,requested_by,idempotency_key,request_sha256)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,'xlsx',$8::text::uuid,
                     $9,$10::text::uuid,$11,$12,$13,$14::jsonb,$15::jsonb,$16,$17::text::uuid,$18,$19)
             RETURNING id::text",
        )
        .bind(&ctx.tenant)
        .bind(&p.company)
        .bind(&p.project)
        .bind(&task)
        .bind(r.criterion.task_version as i32)
        .bind(r.criterion.position as i32)
        .bind(&r.criterion.criterion)
        .bind(&r.agent_id)
        .bind(&r.skill_key)
        .bind(&p.skill_version)
        .bind(request::LOCATION)
        .bind(PRODUCER_BUILD)
        .bind(VALIDATOR_BUILD)
        .bind(request::limits_json(&p.limits).to_string())
        .bind(spec_json.to_string())
        .bind(&p.preview_sha256)
        .bind(&ctx.user)
        .bind(&idem)
        .bind(&request_sha)
        .fetch_one(&mut *ctx.tx)
        .await?;
        for (i, (evidence, rev, size)) in p.inputs.iter().enumerate() {
            sqlx::query(
                "INSERT INTO artifact_production_inputs
                        (tenant_id,company_id,job_id,ordinal,evidence_id,source_kind,artifact_id,run_id,event_seq,
                         path,sha256,mime,size_bytes)
                 VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::uuid,$6,$7::text::uuid,
                         $8::text::uuid,$9,$10,$11,$12,$13)",
            )
            .bind(&ctx.tenant)
            .bind(&p.company)
            .bind(&job)
            .bind(i as i32)
            .bind(evidence)
            .bind(rev.kind)
            .bind(&rev.artifact)
            .bind(&rev.run)
            .bind(rev.seq)
            .bind(&rev.path)
            .bind(&rev.sha256)
            .bind(&rev.mime)
            .bind(*size as i32)
            .execute(&mut *ctx.tx)
            .await?;
        }
        ctx.tx.commit().await?;
        // The first attempt runs now on the permitted worker for this location.
        run::attempt(&app, &headers, &task, &job).await?;
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let dto = job_dto(&mut ctx, &task, &job).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>((axum::http::StatusCode::CREATED, HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let task = uuid_param("taskId", &key)?;
        let exists: Option<i32> = sqlx::query_scalar("SELECT 1 FROM tasks WHERE id=$1::text::uuid AND tenant_id=$2::text::uuid")
            .bind(&task)
            .bind(&ctx.tenant)
            .fetch_optional(&mut *ctx.tx)
            .await?;
        exists.ok_or(Problem::Missing)?;
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT id::text FROM artifact_production_jobs WHERE tenant_id=$1::text::uuid AND task_id=$2::text::uuid
              ORDER BY created_at DESC, id LIMIT 20",
        )
        .bind(&ctx.tenant)
        .bind(&task)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let mut items = Vec::new();
        for j in ids {
            items.push(job_dto(&mut ctx, &task, &j).await?);
        }
        ctx.tx.commit().await?;
        Ok::<_, Problem>((HEADERS, Entity(json!({"items":items}))).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

async fn one(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, job)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let task = uuid_param("taskId", &key)?;
        let job = uuid_param("jobId", &job)?;
        let dto = job_dto(&mut ctx, &task, &job).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>((HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

/// Lease the next attempt of a queued job or one whose worker was lost.
async fn retry(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, job)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let task = uuid_param("taskId", &key)?;
        let job = uuid_param("jobId", &job)?;
        let ran = match image::attempt_if_image(&app, &headers, &task, &job).await? {
            Some(ran) => ran,
            None => run::attempt(&app, &headers, &task, &job).await?,
        };
        if !ran {
            return Err(Problem::CodedConflict(
                "artifact_production_inactive",
                "This job is not waiting for a worker: it is producing under a live lease or has finished.".into(),
                None,
            ));
        }
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let dto = job_dto(&mut ctx, &task, &job).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>((HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

/// The output bytes, through the task: the job, its output digest and every input's read rule are
/// checked again; the raw artifact route never serves workbook kinds.
async fn download(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, job, role)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Response {
    if matches!(role.as_str(), "document" | "form") { return word::handlers::download(app, &id, key, job, role, headers).await; }
    let result = async {
        if matches!(role.as_str(), "pdf" | "markdown") {
            return conversion::download(&app, &headers, &key, &job, &role).await;
        }
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let task = uuid_param("taskId", &key)?;
        let job = uuid_param("jobId", &job)?;
        if !matches!(role.as_str(), "workbook" | "csv" | "deck") {
            return Err(Problem::Missing);
        }
        let row: Option<(String, String, Vec<u8>)> = sqlx::query_as(
            "SELECT o.sha256,o.mime,a.bytes FROM artifact_production_outputs o
               JOIN artifact_production_jobs j ON j.tenant_id=o.tenant_id AND j.id=o.job_id
               JOIN artifacts a ON a.tenant_id=o.tenant_id AND a.id=o.artifact_id
              WHERE o.tenant_id=$1::text::uuid AND o.job_id=$2::text::uuid AND j.task_id=$3::text::uuid AND o.role=$4",
        )
        .bind(&ctx.tenant)
        .bind(&job)
        .bind(&task)
        .bind(&role)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let (sha, mime, bytes) = row.ok_or(Problem::Missing)?;
        if digest(&bytes) != sha {
            return Err(Problem::Missing);
        }
        // The inputs' own read rules still hold for the caller (a run they may no longer read).
        let runs: Vec<Option<String>> = sqlx::query_scalar(
            "SELECT run_id::text FROM artifact_production_inputs WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid",
        )
        .bind(&ctx.tenant)
        .bind(&job)
        .fetch_all(&mut *ctx.tx)
        .await?;
        for run in runs.into_iter().flatten() {
            let visible = sqlx::query("SELECT 1 FROM agent_runs WHERE id=$1::text::uuid")
                .bind(&run)
                .fetch_optional(&mut *ctx.tx)
                .await?
                .is_some();
            if !visible || !aicos_authz::can(&ctx.role, "run.read") {
                return Err(Problem::ForbiddenDetail("You may no longer read this workbook's inputs."));
            }
        }
        ctx.tx.commit().await?;
        let short = &job[..8];
        let (ty, name) = if mime == XLSX_MIME {
            (XLSX_MIME, format!("workbook-{short}.xlsx"))
        } else if mime == decks::PPTX_MIME {
            (decks::PPTX_MIME, format!("deck-{short}.pptx"))
        } else {
            (CSV_MIME, format!("workbook-{short}-summary.csv"))
        };
        Ok::<_, Problem>(
            (
                HEADERS,
                [
                    (header::CONTENT_TYPE, ty.to_owned()),
                    (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\"")),
                    (header::ETAG, format!("\"{sha}\"")),
                ],
                bytes,
            )
                .into_response(),
        )
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReaderIn {
    name: String,
    version: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct EditIn {
    cell: String,
    value: String,
    after_reopen: std::collections::BTreeMap<String, String>,
    chart_ranges: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReceiptIn {
    output_sha256: String,
    reader: ReaderIn,
    recalculated: std::collections::BTreeMap<String, String>,
    edit_reopen: EditIn,
}

/// Record what an independent reader showed for the delivered workbook; the API compares it with
/// the validator's expected values and with values recomputed for the reported edit.
async fn receipt(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, job)): Path<(String, String)>,
    req: Request,
) -> Response {
    let (headers, obj) = split(req);
    if let Some(o) = obj.as_ref().ok().filter(|o| conversion::claims_receipt(o)) {
        match conversion::receipt(&app, &headers, &key, &job, o.clone()).await {
            Ok(Some(r)) => return r,
            Ok(None) => {}
            Err(e) => return e.response(&id),
        }
    }
    // A deck receipt (23d) shares Word's body shape; its observation names slides or presentation mode.
    let deck_body = decks::flow::claims_receipt(&obj);
    if !deck_body && word::handlers::claims_receipt(&obj) { return word::handlers::receipt(app, &id, key, job, headers, obj).await; }
    if !deck_body && image::receipt_requested(&obj) {
        return image::receipt(app, id, key, job, headers, obj).await;
    }
    let result = async {
        let mut ctx = scope(&app, &headers, None, "task.review").await?;
        let task = uuid_param("taskId", &key)?;
        let job = uuid_param("jobId", &job)?;
        if deck_body || decks::flow::is_deck(&mut ctx, &task, &job).await? {
            return decks::flow::receipt(ctx, &task, &job, obj?).await;
        }
        let b: ReceiptIn = serde_json::from_value(Value::Object(obj?)).map_err(|e| {
            Problem::InvalidInput("Request validation failed", json!([crate::tenants::issue("(body)", &e.to_string())]))
        })?;
        let mut errors = Vec::new();
        if !super::input::content_digest(&b.output_sha256) {
            errors.push(crate::tenants::issue("outputSha256", "Invalid string: must match pattern"));
        }
        for (path, v) in [("reader.name", &b.reader.name), ("reader.version", &b.reader.version)] {
            if v.trim().is_empty() || v.chars().count() > 100 {
                errors.push(crate::tenants::issue(path, "Expected 1 to 100 characters."));
            }
        }
        if b.recalculated.len() > 500 || b.edit_reopen.after_reopen.len() > 500 || b.edit_reopen.chart_ranges.len() > 10 {
            errors.push(crate::tenants::issue("(body)", "Too many values."));
        }
        let long = b.recalculated.iter().chain(&b.edit_reopen.after_reopen).any(|(k, v)| k.len() > 64 || v.len() > 64)
            || b.edit_reopen.cell.len() > 64
            || b.edit_reopen.value.len() > 64
            || b.edit_reopen.chart_ranges.iter().any(|r| r.len() > 200);
        if long {
            errors.push(crate::tenants::issue("(body)", "A cell, value or range is too long."));
        }
        if !errors.is_empty() {
            return Err(super::input::invalid(errors));
        }
        let found: Option<(String, String, String, String, Option<String>, Vec<u8>, String)> = sqlx::query_as(
            "SELECT j.company_id::text,o.id::text,o.sha256,j.spec::text,v.expected::text,a.bytes,j.state
               FROM artifact_production_jobs j
               JOIN artifact_production_outputs o ON o.tenant_id=j.tenant_id AND o.job_id=j.id AND o.role='workbook'
               JOIN artifacts a ON a.tenant_id=o.tenant_id AND a.id=o.artifact_id
               LEFT JOIN artifact_production_validations v ON v.tenant_id=j.tenant_id AND v.job_id=j.id
              WHERE j.tenant_id=$1::text::uuid AND j.id=$2::text::uuid AND j.task_id=$3::text::uuid",
        )
        .bind(&ctx.tenant)
        .bind(&job)
        .bind(&task)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let Some((company, output, sha, spec_json, expected, bytes, _state)) = found else {
            let exists: Option<i32> = sqlx::query_scalar(
                "SELECT 1 FROM artifact_production_jobs WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid AND task_id=$3::text::uuid",
            )
            .bind(&ctx.tenant)
            .bind(&job)
            .bind(&task)
            .fetch_optional(&mut *ctx.tx)
            .await?;
            exists.ok_or(Problem::Missing)?;
            return Err(Problem::CodedConflict(
                "artifact_production_inactive",
                "No workbook was produced by this job, so there is nothing for a reader to open.".into(),
                None,
            ));
        };
        if b.output_sha256 != sha {
            return Err(Problem::CodedConflict(
                "artifact_production_inactive",
                "The reader opened a different file than this job delivered (its digest differs). Nothing was recorded.".into(),
                Some(json!([{"path":"outputSha256","message":"Not the delivered workbook."}])),
            ));
        }
        let si: request::SpreadsheetIn = serde_json::from_str(&spec_json).map_err(|_| Problem::Internal)?;
        let spec = request::spec_of(&si).map_err(|_| Problem::Internal)?;
        let mut mismatches: Vec<String> = Vec::new();
        let expected_cells: Vec<(String, String)> = expected
            .as_deref()
            .and_then(|e| serde_json::from_str::<Value>(e).ok())
            .map(|e| expected_cells(&e))
            .unwrap_or_default();
        if expected_cells.is_empty() {
            mismatches.push("The validator recorded no expected values for this workbook.".into());
        }
        mismatches.extend(spreadsheet::validator::compare(&expected_cells, &b.recalculated));
        match spreadsheet::validator::after_edit(&bytes, &spec, &b.edit_reopen.cell, &b.edit_reopen.value) {
            Ok(after) => mismatches.extend(
                spreadsheet::validator::compare(&after, &b.edit_reopen.after_reopen)
                    .into_iter()
                    .map(|m| format!("after the edit and reopen, {m}")),
            ),
            Err(e) => {
                return Err(Problem::ValidationDetail(e, json!([crate::tenants::issue("editReopen.cell", "Not an editable source cell.")])));
            }
        }
        if spec.chart.is_some() {
            let want = spreadsheet::chart_ranges((expected_cells.len() / 2).saturating_sub(1));
            if b.edit_reopen.chart_ranges != want {
                mismatches.push(format!("after reopening, the chart reads {} instead of {}", b.edit_reopen.chart_ranges.join(" and "), want.join(" and ")));
            }
        }
        let outcome = if mismatches.is_empty() { "passed" } else { "failed" };
        sqlx::query(
            "INSERT INTO artifact_production_reader_receipts
                    (tenant_id,company_id,job_id,output_id,output_sha256,reader,reader_version,recalculated,
                     edit_reopen,outcome,mismatches,recorded_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11::jsonb,$12::text::uuid)",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&job)
        .bind(&output)
        .bind(&sha)
        .bind(b.reader.name.trim())
        .bind(b.reader.version.trim())
        .bind(json!(b.recalculated).to_string())
        .bind(json!({"cell":b.edit_reopen.cell,"value":b.edit_reopen.value,
            "afterReopen":b.edit_reopen.after_reopen,"chartRanges":b.edit_reopen.chart_ranges}).to_string())
        .bind(outcome)
        .bind(json!(mismatches).to_string())
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
        let dto = job_dto(&mut ctx, &task, &job).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>((axum::http::StatusCode::CREATED, HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

/// The expected summary cells from a stored validation's `expected` object.
fn expected_cells(e: &Value) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let groups = e["groups"].as_array().cloned().unwrap_or_default();
    for (i, g) in groups.iter().enumerate() {
        out.push((format!("Summary!B{}", i + 2), g["total"].as_str().unwrap_or("").to_owned()));
        out.push((format!("Summary!C{}", i + 2), g["rows"].to_string()));
    }
    let r = groups.len() + 2;
    out.push((format!("Summary!B{r}"), e["total"].as_str().unwrap_or("").to_owned()));
    out.push((format!("Summary!C{r}"), e["rows"].to_string()));
    out
}
