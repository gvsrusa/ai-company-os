//! The deck job on the shared 23a routes (ADR-0238 addendum): preview, confirm, attempt, the job
//! as the API presents it (`DeckProduction`) and reader receipts.
//!
//! A deck request is recognised by its `deck` member. Everything the person reviews is resolved
//! in the caller's transaction exactly as for a workbook: the task and criterion (reauthorized),
//! each pinned input (re-read, re-hashed, and sniffed when it is placed as an image), the employee
//! and optional skill, the location and limits, plus the slide outline and each requested
//! feature's availability. A 3D request is refused before anything is queued. Attempts reuse the
//! 23a lease (`run::lease`) and fence, then produce and validate on a blocking thread.
use super::super::request::{CriterionRef, InputRef};
use super::super::run::{Leased, fail, lease};
use super::super::{HEADERS, idempotency_key};
use super::producer::{Produced, Refusal, produce};
use super::validator::{Observation, Validation, compare_receipt, validate};
use super::*;
use crate::resources::artifact_derivatives::source::{SourceRevision, authorize, digest, read_bytes};
use crate::resources::tasks::criterion_evidence::Selection;
use std::collections::BTreeMap;

pub(in crate::resources) const LOCATION: &str = "platform_network_denied";
const MAX_INPUT_BYTES: u64 = 5_242_880;
const MAX_OUTPUT_BYTES: u64 = 5_242_880;
const TIMEOUT_MAX: u64 = 60;

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources) struct DeckLimitsIn {
    pub max_input_bytes: Option<u64>,
    pub max_output_bytes: Option<u64>,
    pub timeout_seconds: Option<u64>,
}

#[derive(Clone, Copy)]
pub(in crate::resources) struct DeckLimits {
    pub max_input_bytes: u64,
    pub max_output_bytes: u64,
    pub timeout_seconds: u64,
}

impl DeckLimits {
    fn of(l: Option<&DeckLimitsIn>) -> Self {
        Self {
            max_input_bytes: l.and_then(|l| l.max_input_bytes).unwrap_or(MAX_INPUT_BYTES),
            max_output_bytes: l.and_then(|l| l.max_output_bytes).unwrap_or(MAX_OUTPUT_BYTES),
            timeout_seconds: l.and_then(|l| l.timeout_seconds).unwrap_or(TIMEOUT_MAX),
        }
    }
    fn json(&self) -> Value {
        json!({"maxInputBytes":self.max_input_bytes,"maxOutputBytes":self.max_output_bytes,
            "timeoutSeconds":self.timeout_seconds})
    }
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources::artifact_production) struct DeckRequest {
    pub criterion: CriterionRef,
    pub inputs: Vec<InputRef>,
    pub agent_id: String,
    pub skill_key: Option<String>,
    pub location: String,
    pub limits: Option<DeckLimitsIn>,
    pub deck: DeckIn,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_sha256: Option<String>,
}

fn issue(path: &str, message: &str) -> Value {
    crate::tenants::issue(path, message)
}

/// Parse and structurally validate a deck request; `confirm` requires `previewSha256`.
pub(in crate::resources::artifact_production) fn parse(obj: &serde_json::Map<String, Value>, confirm: bool) -> Result<DeckRequest, Problem> {
    let r: DeckRequest = serde_json::from_value(Value::Object(obj.clone()))
        .map_err(|e| Problem::InvalidInput("Request validation failed", json!([issue("(body)", &e.to_string())])))?;
    let mut errors = Vec::new();
    if r.criterion.criterion.is_empty() || r.criterion.criterion.encode_utf16().count() > 2000 {
        errors.push(issue("criterion.criterion", "Expected 1 to 2000 characters."));
    }
    if r.criterion.position > 99 {
        errors.push(issue("criterion.position", "Expected 0 to 99."));
    }
    if r.criterion.task_version < 1 {
        errors.push(issue("criterion.taskVersion", "Expected a positive version."));
    }
    if r.inputs.is_empty() || r.inputs.len() > 4 {
        errors.push(issue("inputs", "Expected 1 to 4 inputs."));
    }
    for (i, inp) in r.inputs.iter().enumerate() {
        if crate::http::parsed_uuid(&inp.evidence_id).is_none() {
            errors.push(issue(&format!("inputs.{i}.evidenceId"), "Invalid UUID"));
        }
    }
    if crate::http::parsed_uuid(&r.agent_id).is_none() {
        errors.push(issue("agentId", "Invalid UUID"));
    }
    if let Some(k) = &r.skill_key {
        let ok = (2..=63).contains(&k.len())
            && k.as_bytes()[0].is_ascii_lowercase()
            && k.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !ok {
            errors.push(issue("skillKey", "Invalid skill key."));
        }
    }
    if !matches!(r.location.as_str(), LOCATION | "private_worker") {
        errors.push(issue("location", "Expected platform_network_denied or private_worker."));
    }
    if let Some(l) = &r.limits {
        for (v, lo, hi, path) in [
            (l.max_input_bytes, 1, MAX_INPUT_BYTES, "limits.maxInputBytes"),
            (l.max_output_bytes, 1024, MAX_OUTPUT_BYTES, "limits.maxOutputBytes"),
            (l.timeout_seconds, 1, TIMEOUT_MAX, "limits.timeoutSeconds"),
        ] {
            if v.is_some_and(|v| v < lo || v > hi) {
                errors.push(issue(path, &format!("Expected {lo} to {hi}.")));
            }
        }
    }
    errors.extend(check_spec(&r.deck, r.inputs.len()));
    match (&r.preview_sha256, confirm) {
        (Some(s), true) if crate::resources::input::content_digest(s) => {}
        (_, true) => errors.push(issue("previewSha256", "Invalid string: must match pattern")),
        (Some(_), false) => errors.push(issue("(body)", "Unrecognized key: \"previewSha256\"")),
        (None, false) => {}
    }
    if !errors.is_empty() {
        return Err(crate::resources::input::invalid(errors));
    }
    Ok(r)
}

fn unavailable(reason: &str, detail: impl Into<String>) -> Problem {
    Problem::CodedConflict("artifact_production_unavailable", detail.into(), Some(json!([{"path":"(reason)","message":reason}])))
}

fn unqualified(detail: impl Into<String>) -> Problem {
    Problem::CodedConflict("artifact_production_route_unqualified", detail.into(), None)
}

struct Plan {
    company: String,
    project: String,
    limits: DeckLimits,
    inputs: Vec<(String, SourceRevision, usize)>,
    skill_version: Option<String>,
    preview: Value,
    preview_sha256: String,
}

async fn plan(ctx: &mut TenantScope, task: &str, r: &DeckRequest) -> Result<Plan, Problem> {
    let limits = DeckLimits::of(r.limits.as_ref());
    let state: Option<(String, String)> =
        sqlx::query_as("SELECT state, title FROM tasks WHERE id=$1::text::uuid AND tenant_id=$2::text::uuid")
            .bind(task)
            .bind(&ctx.tenant)
            .fetch_optional(&mut *ctx.tx)
            .await?;
    let (state, title) = state.ok_or(Problem::Missing)?;
    if matches!(state.as_str(), "accepted" | "cancelled" | "failed") {
        return Err(unavailable("task_closed", format!("The task is {state}; nothing is produced for it now.")));
    }
    if r.location != LOCATION {
        return Err(unqualified("No deck producer is qualified on a private worker. Nothing was produced."));
    }
    if r.deck.wants_3d() {
        return Err(unqualified(
            "3D objects are not supported: no 3D model can be pinned as an input and no reader that can inspect one is available. Nothing was produced; request the deck without 3D (the Morph or presentation profile).",
        ));
    }
    let images: Vec<u32> = r.deck.slides.iter().filter_map(|s| s.image.as_ref().map(|m| m.input)).collect();
    let mut inputs = Vec::new();
    let mut input_dtos = Vec::new();
    let mut company = String::new();
    let mut project = String::new();
    for (i, inp) in r.inputs.iter().enumerate() {
        let sel = Selection {
            position: r.criterion.position as usize,
            criterion: r.criterion.criterion.clone(),
            version: Some(r.criterion.task_version),
            transition: None,
            evidence: Some(inp.evidence_id.clone()),
            sha: None,
        };
        let s = authorize(ctx, task, &sel).await?;
        company = s.company.clone();
        project = s.project.clone();
        let rev = match s.source {
            Ok(rev) => rev,
            Err(("stale", _)) => {
                return Err(Problem::Refused(
                    axum::http::StatusCode::PRECONDITION_FAILED,
                    "artifact_production_preview_stale",
                    format!("The task moved past version {} since this was prepared. Nothing was produced; review it again.", r.criterion.task_version),
                ));
            }
            Err(("denied", _)) => return Err(Problem::ForbiddenDetail("You may no longer read this input, so nothing was produced.")),
            Err((state, reason)) => {
                return Err(unavailable(
                    reason.unwrap_or(state),
                    "This input is not available for this criterion (missing, mismatched or outside the platform). Nothing was produced.",
                ));
            }
        };
        if let Some(run) = &rev.run {
            let pool: Option<Option<String>> = sqlx::query_scalar("SELECT worker_pool_id::text FROM agent_runs WHERE id=$1::text::uuid")
                .bind(run)
                .fetch_optional(&mut *ctx.tx)
                .await?;
            if pool.flatten().is_some() {
                return Err(unqualified(
                    "This input was produced on a private worker pool and stays on that route; no deck producer is qualified there. Nothing was produced.",
                ));
            }
        }
        let bytes = read_bytes(ctx, &rev)
            .await?
            .ok_or_else(|| unavailable("mismatched", "The input's bytes no longer match their recorded digest. Nothing was produced."))?;
        if bytes.len() as u64 > limits.max_input_bytes {
            return Err(unavailable("exceeds_limits", format!("Input {} is {} bytes, over the {}-byte limit.", i + 1, bytes.len(), limits.max_input_bytes)));
        }
        let image = if images.contains(&(i as u32)) {
            let (kind, w, h) = image_info(&bytes).map_err(|e| unavailable("unsupported_input", format!("Input {} cannot be placed as an image: {e}", i + 1)))?;
            json!({"format":kind,"width":w,"height":h})
        } else {
            Value::Null
        };
        input_dtos.push(json!({"evidenceId":inp.evidence_id,"source":rev.dto(),"bytes":bytes.len(),"image":image}));
        inputs.push((inp.evidence_id.clone(), rev, bytes.len()));
    }
    let agent: Option<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT name,status,worker_pool_id::text FROM agents
          WHERE id=$1::text::uuid AND tenant_id=$2::text::uuid AND company_id=$3::text::uuid",
    )
    .bind(&r.agent_id)
    .bind(&ctx.tenant)
    .bind(&company)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some((agent_name, status, pool)) = agent else {
        return Err(Problem::ValidationDetail(
            "Choose an AI employee of this task's company.".into(),
            json!([issue("agentId", "Not an employee of this company.")]),
        ));
    };
    if status != "active" {
        return Err(unavailable("employee_inactive", format!("{agent_name} is {status}; choose an active employee.")));
    }
    if pool.is_some() {
        return Err(unqualified(format!(
            "{agent_name} works on a private worker pool; no deck producer is qualified there, so nothing runs on the platform instead."
        )));
    }
    let skill_version: Option<String> = match &r.skill_key {
        None => None,
        Some(k) => Some(
            sqlx::query_scalar(
                "SELECT i.version_id::text FROM skill_assignments a
                   JOIN skill_installations i ON i.tenant_id=a.tenant_id AND i.company_id=a.company_id AND i.skill_key=a.skill_key
                  WHERE a.tenant_id=$1::text::uuid AND a.company_id=$2::text::uuid AND a.agent_id=$3::text::uuid
                    AND a.skill_key=$4 AND i.state='active'",
            )
            .bind(&ctx.tenant)
            .bind(&company)
            .bind(&r.agent_id)
            .bind(k)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or_else(|| unavailable("skill_unavailable", format!("The skill “{k}” is not an active skill of {agent_name}.")))?,
        ),
    };
    let outline: Vec<Value> = r
        .deck
        .slides
        .iter()
        .enumerate()
        .map(|(i, s)| {
            json!({"position":i+1,"key":s.key,"title":s.title,"bullets":s.bullets.len(),
                "shapes":s.shapes.iter().map(|x| x.key.clone()).collect::<Vec<_>>(),
                "chart":s.chart.as_ref().map(|c| c.kind.clone()),"image":s.image.is_some(),
                "transition":s.transition,"source":s.source})
        })
        .collect();
    let preview = json!({
        "taskId":task,"taskTitle":title,"taskVersion":r.criterion.task_version,
        "criterion":{"position":r.criterion.position,"text":r.criterion.criterion},
        "format":"pptx","profile":r.deck.profile,"inputs":input_dtos,
        "employee":{"id":r.agent_id,"name":agent_name},
        "skill":r.skill_key.as_ref().map(|k| json!({"key":k,"versionId":skill_version})),
        "location":LOCATION,
        "producer":{"build":PRODUCER_BUILD,"writer":WRITER},
        "validator":{"build":VALIDATOR_BUILD},
        "limits":limits.json(),
        "deck":serde_json::to_value(&r.deck).map_err(|_| Problem::Internal)?,
        "outline":outline,
        "features":features(&r.deck),
        "checks":checks_for(&r.deck).iter().map(|(id, label)| json!({"id":id,"label":label})).collect::<Vec<_>>(),
    });
    let preview_sha256 = digest(serde_json::to_string(&preview).map_err(|_| Problem::Internal)?.as_bytes());
    Ok(Plan { company, project, limits, inputs, skill_version, preview, preview_sha256 })
}

/// `POST …/preview` with a `deck` member.
pub(in crate::resources) async fn preview(mut ctx: TenantScope, task: &str, obj: &serde_json::Map<String, Value>) -> Result<Response, Problem> {
    let r = parse(obj, false)?;
    let p = plan(&mut ctx, task, &r).await?;
    ctx.tx.commit().await?;
    let mut dto = p.preview;
    dto["previewSha256"] = json!(p.preview_sha256);
    Ok((HEADERS, Entity(dto)).into_response())
}

/// `POST …/artifact-productions` with a `deck` member: record the job and run its first attempt.
pub(in crate::resources) async fn confirm(
    app: &App,
    headers: &HeaderMap,
    mut ctx: TenantScope,
    task: &str,
    obj: &serde_json::Map<String, Value>,
) -> Result<Response, Problem> {
    let idem = idempotency_key(headers)?;
    let r = parse(obj, true)?;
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
        let dto = dto(&mut ctx, task, &job).await?.ok_or(Problem::Internal)?;
        ctx.tx.commit().await?;
        return Ok((axum::http::StatusCode::OK, HEADERS, Entity(dto)).into_response());
    }
    let p = plan(&mut ctx, task, &r).await?;
    if Some(&p.preview_sha256) != r.preview_sha256.as_ref() {
        return Err(Problem::Refused(
            axum::http::StatusCode::PRECONDITION_FAILED,
            "artifact_production_preview_stale",
            "What would be produced changed since you reviewed it (inputs, employee, limits, slides or checks). Nothing was produced; review the preview again.".into(),
        ));
    }
    let spec_json = serde_json::to_value(&r.deck).map_err(|_| Problem::Internal)?;
    let job: String = sqlx::query_scalar(
        "INSERT INTO artifact_production_jobs
                (tenant_id,company_id,project_id,task_id,task_version,criterion_position,criterion,format,
                 agent_id,skill_key,skill_version_id,location,producer_build,validator_build,limits,spec,
                 preview_sha256,requested_by,idempotency_key,request_sha256)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,'pptx',$8::text::uuid,
                 $9,$10::text::uuid,$11,$12,$13,$14::jsonb,$15::jsonb,$16,$17::text::uuid,$18,$19)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&p.company)
    .bind(&p.project)
    .bind(task)
    .bind(r.criterion.task_version as i32)
    .bind(r.criterion.position as i32)
    .bind(&r.criterion.criterion)
    .bind(&r.agent_id)
    .bind(&r.skill_key)
    .bind(&p.skill_version)
    .bind(LOCATION)
    .bind(PRODUCER_BUILD)
    .bind(VALIDATOR_BUILD)
    .bind(p.limits.json().to_string())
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
    attempt(app, headers, task, &job).await?;
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let dto = dto(&mut ctx, task, &job).await?.ok_or(Problem::Internal)?;
    ctx.tx.commit().await?;
    Ok((axum::http::StatusCode::CREATED, HEADERS, Entity(dto)).into_response())
}

/// Whether `job` of `task` is a deck job (false when it does not exist: the caller answers 404).
pub(in crate::resources) async fn is_deck(ctx: &mut TenantScope, task: &str, job: &str) -> Result<bool, Problem> {
    let format: Option<String> = sqlx::query_scalar(
        "SELECT format FROM artifact_production_jobs WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid AND task_id=$3::text::uuid",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .bind(task)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    Ok(format.as_deref() == Some("pptx"))
}

/// Run the next attempt of a deck job when `job` is one: `None` when it is not a deck job.
pub(in crate::resources) async fn attempt_if_deck(app: &App, headers: &HeaderMap, task: &str, job: &str) -> Result<Option<bool>, Problem> {
    let mut ctx = scope(app, headers, None, "task.write").await?;
    let deck = is_deck(&mut ctx, task, job).await?;
    ctx.tx.commit().await?;
    if !deck {
        return Ok(None);
    }
    attempt(app, headers, task, job).await.map(Some)
}

type Outcome = (Result<Produced, Refusal>, Option<Validation>);

/// Lease (the shared 23a lease: inputs re-read and re-hashed), produce, validate, complete.
async fn attempt(app: &App, headers: &HeaderMap, task: &str, job: &str) -> Result<bool, Problem> {
    let Some(l) = lease(app, headers, task, job).await? else {
        return Ok(false);
    };
    let d: DeckIn = serde_json::from_str(&l.spec_json).map_err(|_| Problem::Internal)?;
    let limits: DeckLimitsIn = serde_json::from_str(&l.limits).map_err(|_| Problem::Internal)?;
    let limits = DeckLimits::of(Some(&limits));
    // Every pinned input, in order (the lease verified them; they are hashed again here).
    let mut ctx = scope(app, headers, None, "task.write").await?;
    let rows: Vec<(String, Option<Vec<u8>>)> = sqlx::query_as(
        "SELECT i.sha256,a.bytes FROM artifact_production_inputs i
           LEFT JOIN artifacts a ON a.tenant_id=i.tenant_id AND a.id=i.artifact_id
          WHERE i.tenant_id=$1::text::uuid AND i.job_id=$2::text::uuid ORDER BY i.ordinal",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .fetch_all(&mut *ctx.tx)
    .await?;
    ctx.tx.commit().await?;
    let intact = rows.iter().all(|(sha, b)| b.as_deref().is_some_and(|b| digest(b) == *sha));
    let shas: Vec<String> = rows.iter().map(|(s, _)| s.clone()).collect();
    let inputs: Vec<Vec<u8>> = rows.into_iter().map(|(_, b)| b.unwrap_or_default()).collect();
    let outcome = if !intact {
        Some((
            Err(Refusal {
                reason: "input_changed",
                detail: "A pinned input's bytes no longer match the digest recorded when the job was confirmed.".into(),
            }),
            None,
        ))
    } else {
        let work = tokio::task::spawn_blocking(move || {
            let produced = produce(&d, &inputs, &shas, limits.max_output_bytes as usize);
            let validation = produced.as_ref().ok().map(|p| validate(&d, &inputs, &p.deck));
            (produced, validation)
        });
        match tokio::time::timeout(std::time::Duration::from_secs(limits.timeout_seconds), work).await {
            Ok(Ok(r)) => Some(r),
            _ => None,
        }
    };
    complete(app, headers, task, job, &l, outcome).await?;
    Ok(true)
}

async fn complete(app: &App, headers: &HeaderMap, task: &str, job: &str, l: &Leased, outcome: Option<Outcome>) -> Result<(), Problem> {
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
    let sha = digest(&produced.deck);
    let artifact: String = sqlx::query_scalar(
        "INSERT INTO artifacts (tenant_id,company_id,kind,content_type,sha256,size_bytes,bytes)
         VALUES ($1::text::uuid,$2::text::uuid,'deck',$3,$4,$5,$6) RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&l.company)
    .bind(PPTX_MIME)
    .bind(&sha)
    .bind(produced.deck.len() as i32)
    .bind(&produced.deck)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let summary = json!({"slides":produced.slides,"objects":produced.objects,"charts":produced.charts,
        "images":produced.images,"transitions":produced.transitions});
    let output: String = sqlx::query_scalar(
        "INSERT INTO artifact_production_outputs
                (tenant_id,company_id,job_id,attempt,role,artifact_id,sha256,size_bytes,mime,producer_build,
                 summary,ordinal,output_key,losses)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,'deck',$5::text::uuid,$6,$7,$8,$9,$10::jsonb,0,'deck','[]'::jsonb)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&l.company)
    .bind(job)
    .bind(l.attempt)
    .bind(&artifact)
    .bind(&sha)
    .bind(produced.deck.len() as i32)
    .bind(PPTX_MIME)
    .bind(PRODUCER_BUILD)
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
    .bind(if validation.passed { "passed" } else { "failed" })
    .bind(validation.checks_json().to_string())
    .bind(validation.expected.to_string())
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
        // Offered through the existing evidence review (a proposed citation); never accepted here.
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
        .bind(
            json!({"jobId":job,"validation":"passed","validator":VALIDATOR_BUILD,"producer":PRODUCER_BUILD,
                "format":"pptx","morphPlayback":if d_has_morph(&l.spec_json) {"not_observed"} else {"not_requested"}})
            .to_string(),
        )
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
    }
    ctx.tx.commit().await?;
    Ok(())
}

fn d_has_morph(spec: &str) -> bool {
    serde_json::from_str::<DeckIn>(spec).is_ok_and(|d| !d.morph_slides().is_empty())
}

macro_rules! ts {
    ($c:literal) => {
        concat!("to_char(", $c, " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")
    };
}

fn parse_json(s: &str) -> Value {
    serde_json::from_str(s).unwrap_or(Value::Null)
}

/// The deck job as the API presents it (`DeckProduction`); `None` when `job` is not a deck job.
pub(in crate::resources) async fn dto(ctx: &mut TenantScope, task: &str, job: &str) -> Result<Option<Value>, Problem> {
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
          WHERE j.tenant_id=$1::text::uuid AND j.id=$2::text::uuid AND j.task_id=$3::text::uuid AND j.format='pptx'"
    ))
    .bind(&ctx.tenant)
    .bind(job)
    .bind(task)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let spec: DeckIn = serde_json::from_str(row.try_get::<&str, _>(14)?).map_err(|_| Problem::Internal)?;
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
        " FROM artifact_production_dispatches WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid ORDER BY attempt"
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
    let mut deck_sha: Option<String> = None;
    let outputs = sqlx::query(concat!(
        "SELECT role,sha256,size_bytes,mime,producer_build,losses::text,summary::text,attempt,output_key,",
        ts!("created_at"),
        " FROM artifact_production_outputs WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid ORDER BY role,ordinal"
    ))
    .bind(&ctx.tenant)
    .bind(job)
    .fetch_all(&mut *ctx.tx)
    .await?
    .iter()
    .map(|r| {
        let role: String = r.try_get(0)?;
        if role == "deck" {
            summary = parse_json(r.try_get::<&str, _>(6)?);
            deck_sha = Some(r.try_get(1)?);
        }
        Ok(json!({"role":role,"sha256":r.try_get::<String,_>(1)?,"bytes":r.try_get::<i32,_>(2)?,
            "mime":r.try_get::<String,_>(3)?,"producerBuild":r.try_get::<String,_>(4)?,
            "losses":parse_json(r.try_get::<&str,_>(5)?),"attempt":r.try_get::<i32,_>(7)?,
            "outputKey":r.try_get::<Option<String>,_>(8)?,"createdAt":r.try_get::<String,_>(9)?}))
    })
    .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let validation = sqlx::query(concat!(
        "SELECT validator_build,outcome,checks::text,expected::text,output_sha256,",
        ts!("created_at"),
        " FROM artifact_production_validations WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid ORDER BY created_at LIMIT 1"
    ))
    .bind(&ctx.tenant)
    .bind(job)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .map(|r| {
        Ok::<_, sqlx::Error>(json!({"validatorBuild":r.try_get::<String,_>(0)?,"outcome":r.try_get::<String,_>(1)?,
            "checks":parse_json(r.try_get::<&str,_>(2)?),
            "expected":r.try_get::<Option<&str>,_>(3)?.map(parse_json),
            "outputSha256":r.try_get::<String,_>(4)?,"createdAt":r.try_get::<String,_>(5)?}))
    })
    .transpose()?;
    let receipts = sqlx::query(concat!(
        "SELECT r.id::text,r.reader,r.reader_version,r.output_sha256,r.operation,r.outcome,r.mismatches::text,
                r.observation::text,r.losses::text,r.recorded_by::text,",
        ts!("r.created_at"),
        " FROM artifact_production_reader_receipts r
          WHERE r.tenant_id=$1::text::uuid AND r.job_id=$2::text::uuid ORDER BY r.created_at, r.id"
    ))
    .bind(&ctx.tenant)
    .bind(job)
    .fetch_all(&mut *ctx.tx)
    .await?
    .iter()
    .map(|r| {
        Ok(json!({"id":r.try_get::<String,_>(0)?,"reader":r.try_get::<String,_>(1)?,
            "readerVersion":r.try_get::<String,_>(2)?,"outputSha256":r.try_get::<String,_>(3)?,
            "operation":r.try_get::<String,_>(4)?,"outcome":r.try_get::<String,_>(5)?,
            "mismatches":parse_json(r.try_get::<&str,_>(6)?),"observation":parse_json(r.try_get::<&str,_>(7)?),
            "losses":parse_json(r.try_get::<&str,_>(8)?),
            "recordedBy":r.try_get::<String,_>(9)?,"recordedAt":r.try_get::<String,_>(10)?}))
    })
    .collect::<Result<Vec<_>, sqlx::Error>>()?;
    // Per-feature qualification for the delivered digest: the latest receipt of each operation decides.
    let latest = |op: &str| {
        receipts
            .iter()
            .rev()
            .find(|r| r["operation"] == op && Some(r["outputSha256"].as_str().unwrap_or("")) == deck_sha.as_deref())
    };
    let observed = |op: &str| match latest(op) {
        None => json!({"status":"not_run","reader":null}),
        Some(r) => json!({"status":if r["outcome"] == "passed" {"observed"} else {"failed"},
            "reader":{"name":r["reader"],"version":r["readerVersion"]}}),
    };
    let check = |id: &str| {
        validation
            .as_ref()
            .and_then(|v| v["checks"].as_array().and_then(|c| c.iter().find(|c| c["id"] == id)).map(|c| c["outcome"].clone()))
            .unwrap_or(Value::Null)
    };
    let morph_requested = !spec.morph_slides().is_empty();
    let edit = observed("edit_reopen");
    let play = observed("open_render");
    let qualification = json!([
        {"feature":"editable_deck","requested":true,"availability":"qualified",
         "validator":check("editable_objects"),"reader":edit},
        {"feature":"pitch_order","requested":spec.profile == "pitch","availability":"qualified",
         "validator":if spec.profile == "pitch" { check("pitch_order") } else { Value::Null },"reader":Value::Null},
        {"feature":"morph","requested":morph_requested,"availability":"structure_only",
         "validator":if morph_requested { check("transitions") } else { Value::Null },
         "reader":if morph_requested { play.clone() } else { Value::Null }},
        {"feature":"model3d","requested":false,"availability":"unsupported","validator":Value::Null,"reader":Value::Null},
    ]);
    let accepted = deck_sha.is_some()
        && edit["status"] == "observed"
        && (!morph_requested || play["status"] == "observed");
    let evidence: Option<String> = match &deck_sha {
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
    Ok(Some(json!({
        "id":row.try_get::<String,_>(0)?,"taskId":row.try_get::<String,_>(1)?,
        "taskVersion":row.try_get::<i32,_>(2)?,
        "criterion":{"position":row.try_get::<i32,_>(3)?,"text":row.try_get::<String,_>(4)?},
        "format":"pptx","profile":spec.profile,
        "employee":{"id":row.try_get::<String,_>(6)?,"name":row.try_get::<String,_>(7)?},
        "skill":skill.map(|k| Ok::<_, sqlx::Error>(json!({"key":k,"versionId":row.try_get::<Option<String>,_>(9)?}))).transpose()?,
        "location":row.try_get::<String,_>(10)?,
        "producer":{"build":row.try_get::<String,_>(11)?,"writer":WRITER},
        "validator":{"build":row.try_get::<String,_>(12)?},
        "limits":parse_json(row.try_get::<&str,_>(13)?),
        "deck":serde_json::to_value(&spec).map_err(|_| Problem::Internal)?,
        "previewSha256":row.try_get::<String,_>(15)?,
        "state":shown,"attempt":row.try_get::<i32,_>(17)?,
        "failure":row.try_get::<Option<String>,_>(19)?.map(|reason| Ok::<_, sqlx::Error>(json!({"reason":reason,"detail":row.try_get::<Option<String>,_>(20)?}))).transpose()?,
        "inputs":inputs,"attempts":attempts,"outputs":outputs,"summary":summary,
        "validation":validation,"readerReceipts":receipts,"qualification":qualification,
        "independentlyAccepted":accepted,"evidenceId":evidence,
        "createdAt":row.try_get::<String,_>(21)?,"completedAt":row.try_get::<Option<String>,_>(22)?,
    })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReaderIn {
    name: String,
    version: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReceiptIn {
    output_sha256: String,
    reader: ReaderIn,
    operation: String,
    observation: Value,
    losses: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct EditIn {
    slide: String,
    object: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AfterIn {
    slide_order: Vec<String>,
    texts: BTreeMap<String, String>,
    transitions: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct EditReopenIn {
    slide_order: Vec<String>,
    edit: EditIn,
    after_reopen: AfterIn,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct OpenRenderIn {
    presentation_mode: bool,
    morph_played: BTreeMap<String, bool>,
}

fn bad(path: &str, msg: &str) -> Problem {
    crate::resources::input::invalid(vec![issue(path, msg)])
}

/// Parse a receipt body (`DeckReaderReceiptCreate`) into its observation.
fn read_receipt(obj: serde_json::Map<String, Value>) -> Result<(ReceiptIn, Observation), Problem> {
    let b: ReceiptIn = serde_json::from_value(Value::Object(obj))
        .map_err(|e| Problem::InvalidInput("Request validation failed", json!([issue("(body)", &e.to_string())])))?;
    if !crate::resources::input::content_digest(&b.output_sha256) {
        return Err(bad("outputSha256", "Invalid string: must match pattern"));
    }
    for (path, v) in [("reader.name", &b.reader.name), ("reader.version", &b.reader.version)] {
        if v.trim().is_empty() || v.chars().count() > 100 {
            return Err(bad(path, "Expected 1 to 100 characters."));
        }
    }
    if b.losses.len() > 20 || b.losses.iter().any(|l| l.trim().is_empty() || l.chars().count() > 200) {
        return Err(bad("losses", "Expected at most 20 losses of 1 to 200 characters."));
    }
    let short = |s: &String| s.chars().count() <= 500;
    let obs = match b.operation.as_str() {
        "edit_reopen" => {
            let o: EditReopenIn = serde_json::from_value(b.observation.clone())
                .map_err(|e| bad("observation", &e.to_string()))?;
            let lists = o.slide_order.len() <= 60 && o.after_reopen.slide_order.len() <= 60;
            let maps = o.after_reopen.texts.len() <= 400 && o.after_reopen.transitions.len() <= 60;
            let lens = o.slide_order.iter().chain(&o.after_reopen.slide_order).all(short)
                && o.after_reopen.texts.iter().chain(&o.after_reopen.transitions).all(|(k, v)| short(k) && short(v))
                && [&o.edit.slide, &o.edit.object, &o.edit.text].into_iter().all(short)
                && !o.edit.text.is_empty();
            if !(lists && maps && lens) {
                return Err(bad("observation", "Too many or too long values."));
            }
            Observation::EditReopen {
                slide_order: o.slide_order,
                edit_slide: o.edit.slide,
                edit_object: o.edit.object,
                edit_text: o.edit.text,
                after_order: o.after_reopen.slide_order,
                after_texts: o.after_reopen.texts,
                after_transitions: o.after_reopen.transitions,
            }
        }
        "open_render" => {
            let o: OpenRenderIn = serde_json::from_value(b.observation.clone())
                .map_err(|e| bad("observation", &e.to_string()))?;
            if o.morph_played.len() > 60 || !o.morph_played.keys().all(short) {
                return Err(bad("observation", "Too many or too long values."));
            }
            Observation::OpenRender { presentation_mode: o.presentation_mode, morph_played: o.morph_played }
        }
        _ => return Err(bad("operation", "Expected edit_reopen or open_render.")),
    };
    Ok((b, obs))
}

/// A deck reader receipt: its observation lists slides (`edit_reopen`) or reports presentation mode
/// (`open_render`). Word receipts share the outer shape, so the observation decides.
pub(in crate::resources) fn claims_receipt(obj: &Result<serde_json::Map<String, Value>, Problem>) -> bool {
    obj.as_ref().is_ok_and(|o| {
        o.get("observation")
            .and_then(Value::as_object)
            .is_some_and(|ob| ob.contains_key("slideOrder") || ob.contains_key("presentationMode"))
    })
}

/// `POST …/reader-receipts` for a deck job: compare what a reader showed with the spec, bound to
/// the delivered digest.
pub(in crate::resources) async fn receipt(
    mut ctx: TenantScope,
    task: &str,
    job: &str,
    obj: serde_json::Map<String, Value>,
) -> Result<Response, Problem> {
    let (b, obs) = read_receipt(obj)?;
    let found: Option<(String, String, String, String)> = sqlx::query_as(
        "SELECT j.company_id::text,o.id::text,o.sha256,j.spec::text
           FROM artifact_production_jobs j
           JOIN artifact_production_outputs o ON o.tenant_id=j.tenant_id AND o.job_id=j.id AND o.role='deck'
          WHERE j.tenant_id=$1::text::uuid AND j.id=$2::text::uuid AND j.task_id=$3::text::uuid",
    )
    .bind(&ctx.tenant)
    .bind(job)
    .bind(task)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some((company, output, sha, spec)) = found else {
        let exists = sqlx::query("SELECT 1 FROM artifact_production_jobs WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid AND task_id=$3::text::uuid")
            .bind(&ctx.tenant)
            .bind(job)
            .bind(task)
            .fetch_optional(&mut *ctx.tx)
            .await?;
        if exists.is_none() {
            return Err(Problem::Missing);
        }
        return Err(Problem::CodedConflict(
            "artifact_production_inactive",
            "No deck was produced by this job, so there is nothing for a reader to open.".into(),
            None,
        ));
    };
    if b.output_sha256 != sha {
        return Err(Problem::CodedConflict(
            "artifact_production_inactive",
            "The reader opened a different file than this job delivered (its digest differs). Nothing was recorded.".into(),
            Some(json!([{"path":"outputSha256","message":"Not the delivered deck."}])),
        ));
    }
    let d: DeckIn = serde_json::from_str(&spec).map_err(|_| Problem::Internal)?;
    let mismatches = compare_receipt(&d, &obs, &b.losses)
        .map_err(|e| Problem::ValidationDetail(e, json!([issue("observation.edit", "Not an object of the delivered deck.")])))?;
    let outcome = if mismatches.is_empty() { "passed" } else { "failed" };
    sqlx::query(
        "INSERT INTO artifact_production_reader_receipts
                (tenant_id,company_id,job_id,output_id,output_sha256,reader,reader_version,operation,observation,
                 losses,outcome,mismatches,recorded_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12::jsonb,$13::text::uuid)",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(job)
    .bind(&output)
    .bind(&sha)
    .bind(b.reader.name.trim())
    .bind(b.reader.version.trim())
    .bind(&b.operation)
    .bind(b.observation.to_string())
    .bind(json!(b.losses).to_string())
    .bind(outcome)
    .bind(json!(mismatches).to_string())
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    let dto = dto(&mut ctx, task, job).await?.ok_or(Problem::Internal)?;
    ctx.tx.commit().await?;
    Ok((axum::http::StatusCode::CREATED, HEADERS, Entity(dto)).into_response())
}
