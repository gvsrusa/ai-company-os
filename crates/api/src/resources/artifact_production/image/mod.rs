//! Cowork 23b (ADR-0238 addendum): the image lane of artifact production.
//!
//! Four operations are registered on the shared production routes. `process` (crop, resize and
//! re-encode a batch of up to four pinned PNG/JPEG inputs) runs in-process on the platform with
//! no model call: [`producer`] uses `image =0.25.10`; [`validator`] is independent of it and
//! decodes with `zune-png`/`zune-jpeg`. `generate`, `edit` and `recognize` need a model route
//! that takes or returns image bytes; none is qualified in this build, so [`operations`] reports
//! them unavailable and a request for one is refused once its reviewed values are resolved, with
//! nothing reserved, sent or charged. No image is ever made up.
//!
//! Each produced item is an identified output (role `image`, key `item-N`) with its own
//! validation and reader receipts, read and downloaded only through the task
//! (`…/outputs/image/{output_id}`); the raw artifact route never serves production images.
pub(in crate::resources) mod plan;
pub(in crate::resources) mod producer;
pub(in crate::resources) mod run;
pub(in crate::resources) mod validator;

use super::super::artifact_derivatives::source::digest;
use super::*;

pub(in crate::resources) const PRODUCER_BUILD: &str = "aicos-image-producer@2026.12.1";
pub(in crate::resources) const VALIDATOR_BUILD: &str = "aicos-image-validator@2026.12.1";
/// The libraries the producer links (provenance; the validator uses none of them).
pub(in crate::resources) const LIBRARY: &str = "image 0.25.10 (png 0.18.1, zune-jpeg 0.5.15 decode)";
/// The validator's own decoders.
pub(in crate::resources) const DECODER: &str = "zune-png 0.5.2, zune-jpeg 0.5.15";
pub(in crate::resources) const DESTINATION: &str =
    "Processed on the platform, network-denied: the images are not sent to a model or any other service.";

const ROLE: &str = "image";

macro_rules! ts {
    ($c:literal) => {
        concat!("to_char(", $c, " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")
    };
}

/// An image request is the shared request with the `image` extension in place of `spreadsheet`.
pub(super) fn requested(obj: &Result<serde_json::Map<String, Value>, Problem>) -> bool {
    obj.as_ref().is_ok_and(|o| o.contains_key("image") && !o.contains_key("spreadsheet"))
}

/// A reader receipt for an image names its typed operation.
pub(super) fn receipt_requested(obj: &Result<serde_json::Map<String, Value>, Problem>) -> bool {
    obj.as_ref().is_ok_and(|o| o.contains_key("operation"))
}

pub(super) async fn is_image_job(ctx: &mut TenantScope, task: &str, job: &str) -> Result<bool, Problem> {
    let format: Option<String> = sqlx::query_scalar(
        "SELECT format FROM artifact_production_jobs WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid AND task_id=$3::text::uuid",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .bind(task)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    Ok(format.as_deref() == Some("image"))
}

/// Run the next attempt when `job` is an image job (`None` when it is another format's).
pub(super) async fn attempt_if_image(app: &App, headers: &HeaderMap, task: &str, job: &str) -> Result<Option<bool>, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let image = is_image_job(&mut ctx, task, job).await?;
    ctx.tx.commit().await?;
    if !image {
        return Ok(None);
    }
    Ok(Some(run::attempt(app, headers, task, job).await?))
}

fn operation(op: &str) -> Value {
    if op == "process" {
        return json!({"operation":op,"state":"available","code":null,"reason":null,
            "location":request::LOCATION,"producer":{"build":PRODUCER_BUILD,"library":LIBRARY},
            "validator":{"build":VALIDATOR_BUILD,"decoder":DECODER},"maxChargeMicros":0});
    }
    let (code, reason) = plan::model_unavailable(op);
    json!({"operation":op,"state":"unavailable","code":code,"reason":reason,"location":null,
        "producer":null,"validator":null,"maxChargeMicros":null})
}

/// GET …/artifact-productions/image-operations: which image operations have a qualified route.
pub(super) async fn operations(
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
        ctx.tx.commit().await?;
        let ops: Vec<Value> = ["process", "generate", "edit", "recognize"].into_iter().map(operation).collect();
        Ok::<_, Problem>((HEADERS, Entity(json!({"operations":ops}))).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn preview(
    app: App,
    id: RequestId,
    key: String,
    headers: HeaderMap,
    obj: Result<serde_json::Map<String, Value>, Problem>,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "task.write").await?;
        let task = uuid_param("taskId", &key)?;
        let r = plan::parse_body(&obj?, false)?;
        let p = plan::plan(&mut ctx, &task, &r).await?;
        ctx.tx.commit().await?;
        let mut dto = p.preview;
        dto["previewSha256"] = json!(p.preview_sha256);
        Ok::<_, Problem>((HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

/// Confirm a reviewed image preview: record the job and its pinned inputs, then run the batch.
pub(super) async fn confirm(
    app: App,
    id: RequestId,
    key: String,
    headers: HeaderMap,
    obj: Result<serde_json::Map<String, Value>, Problem>,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "task.write").await?;
        let task = uuid_param("taskId", &key)?;
        let idem = idempotency_key(&headers)?;
        let r = plan::parse_body(&obj?, true)?;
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
            let dto = super::job_dto(&mut ctx, &task, &job).await?;
            ctx.tx.commit().await?;
            return Ok((axum::http::StatusCode::OK, HEADERS, Entity(dto)).into_response());
        }
        let p = plan::plan(&mut ctx, &task, &r).await?;
        if Some(&p.preview_sha256) != r.preview_sha256.as_ref() {
            return Err(Problem::Refused(
                axum::http::StatusCode::PRECONDITION_FAILED,
                "artifact_production_preview_stale",
                "What would be produced changed since you reviewed it (inputs, employee, limits or checks). Nothing was produced; review the preview again.".into(),
            ));
        }
        let spec_json = serde_json::to_value(&r.image).map_err(|_| Problem::Internal)?;
        let job: String = sqlx::query_scalar(
            "INSERT INTO artifact_production_jobs
                    (tenant_id,company_id,project_id,task_id,task_version,criterion_position,criterion,format,
                     agent_id,skill_key,skill_version_id,location,producer_build,validator_build,limits,spec,
                     preview_sha256,requested_by,idempotency_key,request_sha256)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,'image',$8::text::uuid,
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
        .bind(plan::limits_json(&p.limits).to_string())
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
        run::attempt(&app, &headers, &task, &job).await?;
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let dto = super::job_dto(&mut ctx, &task, &job).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>((axum::http::StatusCode::CREATED, HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

fn parse(s: &str) -> Result<Value, sqlx::Error> {
    serde_json::from_str(s).map_err(|_| sqlx::Error::Protocol("stored json".into()))
}

/// The image job as the API presents it (`ImageProduction`), read in the caller's transaction.
pub(super) async fn job_dto(ctx: &mut TenantScope, task: &str, job: &str) -> Result<Value, Problem> {
    let row = sqlx::query(concat!(
        "SELECT j.id::text,j.task_id::text,j.task_version,j.criterion_position,j.criterion,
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
          WHERE j.tenant_id=$1::text::uuid AND j.id=$2::text::uuid AND j.task_id=$3::text::uuid AND j.format='image'"
    ))
    .bind(&ctx.tenant)
    .bind(job)
    .bind(task)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let state: String = row.try_get(15)?;
    let lost: bool = row.try_get(17)?;
    let spec: Value = parse(row.try_get::<&str, _>(13)?)?;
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
    let outputs = sqlx::query(concat!(
        "SELECT o.id::text,o.ordinal,o.output_key,o.sha256,o.size_bytes,o.mime,o.producer_build,o.losses::text,
                o.summary::text,o.attempt,",
        ts!("o.created_at"),
        ",v.validator_build,v.outcome,v.checks::text,v.expected::text,v.output_sha256,",
        ts!("v.created_at"),
        "
           FROM artifact_production_outputs o
           LEFT JOIN artifact_production_validations v
                  ON v.tenant_id=o.tenant_id AND v.job_id=o.job_id AND v.output_id=o.id
          WHERE o.tenant_id=$1::text::uuid AND o.job_id=$2::text::uuid AND o.role='image' ORDER BY o.ordinal"
    ))
    .bind(&ctx.tenant)
    .bind(job)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let receipts = sqlx::query(concat!(
        "SELECT r.id::text,r.output_id::text,r.reader,r.reader_version,r.output_sha256,r.operation,r.outcome,
                r.mismatches::text,r.observation::text,r.losses::text,r.recorded_by::text,",
        ts!("r.created_at"),
        "
           FROM artifact_production_reader_receipts r
          WHERE r.tenant_id=$1::text::uuid AND r.job_id=$2::text::uuid ORDER BY r.created_at, r.id"
    ))
    .bind(&ctx.tenant)
    .bind(job)
    .fetch_all(&mut *ctx.tx)
    .await?
    .iter()
    .map(|r| {
        Ok((
            r.try_get::<String, _>(1)?,
            json!({"id":r.try_get::<String,_>(0)?,"reader":r.try_get::<String,_>(2)?,
                "readerVersion":r.try_get::<String,_>(3)?,"outputSha256":r.try_get::<String,_>(4)?,
                "operation":r.try_get::<String,_>(5)?,"outcome":r.try_get::<String,_>(6)?,
                "mismatches":parse(r.try_get::<&str,_>(7)?)?,"observed":parse(r.try_get::<&str,_>(8)?)?,
                "losses":parse(r.try_get::<&str,_>(9)?)?,"recordedBy":r.try_get::<String,_>(10)?,
                "recordedAt":r.try_get::<String,_>(11)?}),
        ))
    })
    .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let offered: Vec<(String, String)> = sqlx::query_as(
        "SELECT id::text,content_sha256 FROM evidence_records WHERE tenant_id=$1::text::uuid AND subject_type='task'
           AND subject_id=$2::text::uuid AND evidence_type='artifact_production' AND origin=$3 ORDER BY created_at",
    )
    .bind(&ctx.tenant)
    .bind(task)
    .bind(format!("artifact-production:{job}"))
    .fetch_all(&mut *ctx.tx)
    .await?;
    let finished = matches!(state.as_str(), "validated" | "validation_failed" | "production_failed");
    let mut items = Vec::new();
    for (i, input) in inputs.iter().enumerate() {
        let o = outputs.iter().find(|o| o.try_get::<i32, _>(1).ok() == Some(i as i32));
        let Some(o) = o else {
            items.push(json!({"input":i,"sourceSha256":input["source"]["sha256"],
                "state":if finished { "not_produced" } else { "pending" },
                "output":null,"validation":null,"readerReceipts":[],"independentlyAccepted":false,
                "evidenceId":null,"charge":{"micros":0,"route":null}}));
            continue;
        };
        let output_id: String = o.try_get(0)?;
        let sha: String = o.try_get(3)?;
        let summary = parse(o.try_get::<&str, _>(8)?)?;
        let validation = match o.try_get::<Option<String>, _>(11)? {
            None => Value::Null,
            Some(build) => json!({"validatorBuild":build,"outcome":o.try_get::<String,_>(12)?,
                "checks":parse(o.try_get::<&str,_>(13)?)?,
                "expected":o.try_get::<Option<&str>,_>(14)?.map(parse).transpose()?,
                "outputSha256":o.try_get::<String,_>(15)?,"createdAt":o.try_get::<String,_>(16)?}),
        };
        let mine: Vec<Value> = receipts.iter().filter(|(out, _)| *out == output_id).map(|(_, r)| r.clone()).collect();
        let accepted = mine.iter().any(|r| r["outcome"] == "passed" && r["outputSha256"] == json!(sha));
        let passed = validation["outcome"] == "passed";
        items.push(json!({
            "input":i,"sourceSha256":input["source"]["sha256"],
            "state":if passed { "validated" } else { "validation_failed" },
            "output":{"id":output_id,"role":ROLE,"ordinal":i,"key":o.try_get::<Option<String>,_>(2)?,
                "sha256":sha,"bytes":o.try_get::<i32,_>(4)?,"mime":o.try_get::<String,_>(5)?,
                "producerBuild":o.try_get::<String,_>(6)?,"losses":parse(o.try_get::<&str,_>(7)?)?,
                "width":summary["width"],"height":summary["height"],
                "lineage":{"sourceSha256":summary["sourceSha256"],"operation":summary["operation"],"steps":summary["steps"]},
                "attempt":o.try_get::<i32,_>(9)?,"createdAt":o.try_get::<String,_>(10)?},
            "validation":validation,"readerReceipts":mine,"independentlyAccepted":accepted,
            "evidenceId":offered.iter().find(|(_, s)| *s == sha).map(|(id, _)| id.clone()),
            "charge":{"micros":0,"route":null},
        }));
    }
    let all_accepted = !items.is_empty() && items.iter().all(|i| i["independentlyAccepted"] == true);
    let shown = if lost { "worker_lost" } else if state == "leased" { "producing" } else { state.as_str() };
    let skill: Option<String> = row.try_get(7)?;
    Ok(json!({
        "id":row.try_get::<String,_>(0)?,"taskId":row.try_get::<String,_>(1)?,
        "taskVersion":row.try_get::<i32,_>(2)?,
        "criterion":{"position":row.try_get::<i32,_>(3)?,"text":row.try_get::<String,_>(4)?},
        "format":"image","operation":spec["operation"],
        "employee":{"id":row.try_get::<String,_>(5)?,"name":row.try_get::<String,_>(6)?},
        "skill":skill.map(|k| Ok::<_, sqlx::Error>(json!({"key":k,"versionId":row.try_get::<Option<String>,_>(8)?}))).transpose()?,
        "location":row.try_get::<String,_>(9)?,
        "producer":{"build":row.try_get::<String,_>(10)?,"library":LIBRARY},
        "validator":{"build":row.try_get::<String,_>(11)?,"decoder":DECODER},
        "limits":parse(row.try_get::<&str,_>(12)?)?,
        "image":spec,
        "previewSha256":row.try_get::<String,_>(14)?,
        "state":shown,"attempt":row.try_get::<i32,_>(16)?,
        "failure":row.try_get::<Option<String>,_>(18)?.map(|reason| Ok::<_, sqlx::Error>(json!({"reason":reason,"detail":row.try_get::<Option<String>,_>(19)?}))).transpose()?,
        "inputs":inputs,"attempts":attempts,"items":items,
        "charge":{"micros":0,"heldMicros":0,"detail":"Processing calls no model; nothing was reserved or charged."},
        "independentlyAccepted":all_accepted,
        "createdAt":row.try_get::<String,_>(20)?,"completedAt":row.try_get::<Option<String>,_>(21)?,
    }))
}

/// One identified output's bytes, through the task: the job, the output's digest and every
/// input's read rule are checked again (GET …/outputs/{role}/{output_id}).
pub(super) async fn download(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, job, role, output)): Path<(String, String, String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let task = uuid_param("taskId", &key)?;
        let job = uuid_param("jobId", &job)?;
        let output = uuid_param("outputId", &output)?;
        if role != ROLE {
            return Err(Problem::Missing);
        }
        let row: Option<(String, String, Option<String>, Vec<u8>)> = sqlx::query_as(
            "SELECT o.sha256,o.mime,o.output_key,a.bytes FROM artifact_production_outputs o
               JOIN artifact_production_jobs j ON j.tenant_id=o.tenant_id AND j.id=o.job_id
               JOIN artifacts a ON a.tenant_id=o.tenant_id AND a.id=o.artifact_id
              WHERE o.tenant_id=$1::text::uuid AND o.job_id=$2::text::uuid AND j.task_id=$3::text::uuid
                AND o.role=$4 AND o.id=$5::text::uuid",
        )
        .bind(&ctx.tenant)
        .bind(&job)
        .bind(&task)
        .bind(&role)
        .bind(&output)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let (sha, mime, key, bytes) = row.ok_or(Problem::Missing)?;
        if digest(&bytes) != sha || !matches!(mime.as_str(), "image/png" | "image/jpeg") {
            return Err(Problem::Missing);
        }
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
                return Err(Problem::ForbiddenDetail("You may no longer read this image's inputs."));
            }
        }
        ctx.tx.commit().await?;
        let ext = if mime == "image/png" { "png" } else { "jpg" };
        let name = format!("image-{}-{}.{ext}", &job[..8], key.unwrap_or_else(|| "item".into()));
        Ok::<_, Problem>(
            (
                HEADERS,
                [
                    (header::CONTENT_TYPE, mime),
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

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ObservedIn {
    format: String,
    width: u32,
    height: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReceiptIn {
    output_id: String,
    output_sha256: String,
    reader: ReaderIn,
    operation: String,
    observed: ObservedIn,
    losses: Vec<String>,
}

/// Record what an independent image reader showed for one delivered image; the API compares the
/// observation with the size and format the validator confirmed for that exact digest.
pub(super) async fn receipt(
    app: App,
    id: RequestId,
    key: String,
    job: String,
    headers: HeaderMap,
    obj: Result<serde_json::Map<String, Value>, Problem>,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "task.review").await?;
        let task = uuid_param("taskId", &key)?;
        let job = uuid_param("jobId", &job)?;
        let b: ReceiptIn = serde_json::from_value(Value::Object(obj?)).map_err(|e| {
            Problem::InvalidInput("Request validation failed", json!([crate::tenants::issue("(body)", &e.to_string())]))
        })?;
        let mut errors = Vec::new();
        if crate::http::parsed_uuid(&b.output_id).is_none() {
            errors.push(crate::tenants::issue("outputId", "Invalid UUID"));
        }
        if !super::super::input::content_digest(&b.output_sha256) {
            errors.push(crate::tenants::issue("outputSha256", "Invalid string: must match pattern"));
        }
        for (path, v) in [("reader.name", &b.reader.name), ("reader.version", &b.reader.version)] {
            if v.trim().is_empty() || v.chars().count() > 100 {
                errors.push(crate::tenants::issue(path, "Expected 1 to 100 characters."));
            }
        }
        if b.operation != "open_render" {
            errors.push(crate::tenants::issue("operation", "Expected open_render."));
        }
        if !matches!(b.observed.format.as_str(), "png" | "jpeg") {
            errors.push(crate::tenants::issue("observed.format", "Expected png or jpeg."));
        }
        if !(1..=8192).contains(&b.observed.width) || !(1..=8192).contains(&b.observed.height) {
            errors.push(crate::tenants::issue("observed", "Expected 1 to 8192 pixels a side."));
        }
        if b.losses.len() > 20 || b.losses.iter().any(|l| l.trim().is_empty() || l.chars().count() > 200) {
            errors.push(crate::tenants::issue("losses", "Expected at most 20 losses of 1 to 200 characters."));
        }
        if !errors.is_empty() {
            return Err(super::super::input::invalid(errors));
        }
        if !is_image_job(&mut ctx, &task, &job).await? {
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
                "This job produced no images, so an image reader's receipt does not apply.".into(),
                None,
            ));
        }
        let found: Option<(String, String, Option<String>)> = sqlx::query_as(
            "SELECT j.company_id::text,o.sha256,v.expected::text
               FROM artifact_production_outputs o
               JOIN artifact_production_jobs j ON j.tenant_id=o.tenant_id AND j.id=o.job_id
               LEFT JOIN artifact_production_validations v ON v.tenant_id=o.tenant_id AND v.output_id=o.id AND v.outcome='passed'
              WHERE o.tenant_id=$1::text::uuid AND o.job_id=$2::text::uuid AND j.task_id=$3::text::uuid
                AND o.role='image' AND o.id=$4::text::uuid",
        )
        .bind(&ctx.tenant)
        .bind(&job)
        .bind(&task)
        .bind(&b.output_id)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let (company, sha, expected) = found.ok_or_else(|| {
            Problem::CodedConflict(
                "artifact_production_inactive",
                "This job delivered no such image, so there is nothing for a reader to open.".into(),
                Some(json!([{"path":"outputId","message":"Not an output of this job."}])),
            )
        })?;
        if b.output_sha256 != sha {
            return Err(Problem::CodedConflict(
                "artifact_production_inactive",
                "The reader opened a different file than this job delivered (its digest differs). Nothing was recorded.".into(),
                Some(json!([{"path":"outputSha256","message":"Not the delivered image."}])),
            ));
        }
        let mut mismatches: Vec<String> = Vec::new();
        match expected.as_deref().map(serde_json::from_str::<Value>) {
            Some(Ok(e)) => {
                if e["format"] != json!(b.observed.format) {
                    mismatches.push(format!("the reader shows {}, but {} was delivered", b.observed.format, e["format"].as_str().unwrap_or("?")));
                }
                if e["width"] != json!(b.observed.width) || e["height"] != json!(b.observed.height) {
                    mismatches.push(format!(
                        "the reader shows {}×{}, but {}×{} was delivered",
                        b.observed.width, b.observed.height, e["width"], e["height"]
                    ));
                }
            }
            _ => mismatches.push("The validator did not pass this image, so there is no confirmed size or format to compare.".into()),
        }
        let outcome = if mismatches.is_empty() { "passed" } else { "failed" };
        sqlx::query(
            "INSERT INTO artifact_production_reader_receipts
                    (tenant_id,company_id,job_id,output_id,output_sha256,reader,reader_version,operation,observation,
                     losses,outcome,mismatches,recorded_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,'open_render',$8::jsonb,
                     $9::jsonb,$10,$11::jsonb,$12::text::uuid)",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&job)
        .bind(&b.output_id)
        .bind(&sha)
        .bind(b.reader.name.trim())
        .bind(b.reader.version.trim())
        .bind(json!(b.observed).to_string())
        .bind(json!(b.losses).to_string())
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
