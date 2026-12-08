//! Cowork 23e (ADR-0238 addendum): Markdown, PDF and explicitly qualified conversions.
//!
//! A conversion job uses the shared production job (format `conversion`): it is previewed and
//! confirmed against an authorized task, criterion, one pinned source revision, employee/skill,
//! location and limits, then run attempt by attempt under the shared lease and fence
//! ([`super::run`]). Each source → target pair is a separate profile with its own availability:
//!
//! | Profile            | Target                    | Status on this platform                    |
//! | ------------------ | ------------------------- | ------------------------------------------ |
//! | `markdown_to_pdf`  | `pdf` (application/pdf)   | available, network-denied, in process      |
//! | `pdf_to_markdown`  | `markdown` (text/markdown) | available for text-bearing PDFs; no OCR   |
//! | `markdown_to_docx` | `document` (DOCX)         | unavailable: needs the 23c Word writer     |
//!
//! Anything else is not a profile, so it is refused. The preview states every loss the
//! conversion will make, per element, and which requested preservations those losses break;
//! the output records the losses actually made; the validator ([`validator`]) measures fidelity
//! independently; reader receipts bind what an independent reader showed to the delivered digest.
//! The source is never changed: a failed conversion leaves it exactly as pinned.
pub(in crate::resources) mod markdown;
pub(in crate::resources) mod pdf;
pub(in crate::resources) mod producer;
pub(in crate::resources) mod validator;

use super::super::artifact_derivatives::source::{SourceRevision, authorize, digest, read_bytes};
use super::super::tasks::criterion_evidence::Selection;
use super::request::{CriterionRef, InputRef, LOCATION, LimitsIn, limits_json, limits_of, unavailable};
#[cfg(test)]
pub(in crate::resources) const DEFAULT_LIMITS: Limits = super::request::DEFAULT_LIMITS;
pub(in crate::resources) use super::spreadsheet::Limits;
use super::*;

/// The producer build recorded with every output (bump on any change to what it writes).
pub(in crate::resources) const PRODUCER_BUILD: &str = "aicos-conversion-producer@2026.12.1";
/// The validator build recorded with every validation receipt.
pub(in crate::resources) const VALIDATOR_BUILD: &str = "aicos-conversion-validator@2026.12.1";
pub(in crate::resources) const MARKDOWN_MIME: &str = "text/markdown; charset=utf-8";
pub(in crate::resources) const PDF_MIME: &str = "application/pdf";
const DOCX_MIME: &str = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::resources) enum Profile {
    MarkdownToPdf,
    PdfToMarkdown,
    MarkdownToDocx,
}

impl Profile {
    fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "markdown_to_pdf" => Self::MarkdownToPdf,
            "pdf_to_markdown" => Self::PdfToMarkdown,
            "markdown_to_docx" => Self::MarkdownToDocx,
            _ => return None,
        })
    }
    pub(in crate::resources) fn name(self) -> &'static str {
        match self {
            Self::MarkdownToPdf => "markdown_to_pdf",
            Self::PdfToMarkdown => "pdf_to_markdown",
            Self::MarkdownToDocx => "markdown_to_docx",
        }
    }
    fn source_mime(self) -> &'static str {
        match self {
            Self::PdfToMarkdown => PDF_MIME,
            _ => MARKDOWN_MIME,
        }
    }
    /// (output role, MIME, artifact kind)
    fn target(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::MarkdownToPdf => ("pdf", PDF_MIME, "pdf"),
            Self::PdfToMarkdown => ("markdown", MARKDOWN_MIME, "markdown"),
            Self::MarkdownToDocx => ("document", DOCX_MIME, "document"),
        }
    }
    /// The converter recorded as provenance.
    fn writer(self) -> &'static str {
        match self {
            Self::MarkdownToPdf => "pulldown-cmark@0.13.6 + aicos-pdf-writer@2026.12.1",
            Self::PdfToMarkdown => "lopdf@0.47.0 text extraction + aicos-markdown-writer@2026.12.1",
            Self::MarkdownToDocx => "none",
        }
    }
    /// The independent-reader operation that accepts a delivered output of this profile.
    fn acceptance(self) -> &'static str {
        match self {
            Self::MarkdownToPdf => "compare_pages",
            _ => "edit_reopen",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(in crate::resources) struct Preserve {
    pub text_order: bool,
    pub headings: bool,
    pub links: bool,
    pub tables: bool,
    pub images: bool,
}

#[derive(Clone, Debug)]
pub(in crate::resources) struct Spec {
    pub profile: Profile,
    pub title: Option<String>,
    pub max_pages: usize,
    pub max_elements: usize,
    pub preserve: Preserve,
    pub max_text_loss_permille: u32,
}

/// One stated loss: what kind, on which element, and why.
#[derive(Clone, Debug)]
pub(in crate::resources) struct Loss {
    pub kind: &'static str,
    pub element: String,
    pub detail: String,
}

impl Loss {
    pub(in crate::resources) fn new(kind: &'static str, element: String, detail: String) -> Self {
        Self { kind, element, detail }
    }
    fn json(&self) -> Value {
        json!({"kind":self.kind,"element":self.element,"detail":self.detail})
    }
}

fn losses_json(l: &[Loss]) -> Value {
    Value::Array(l.iter().take(500).map(Loss::json).collect())
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources) struct BoundsIn {
    pub max_pages: u32,
    pub max_elements: u32,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources) struct PreserveIn {
    pub text_order: bool,
    pub headings: bool,
    pub links: bool,
    pub tables: bool,
    pub images: bool,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources) struct ToleranceIn {
    pub max_text_loss_permille: u32,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources) struct ConversionIn {
    pub profile: String,
    pub source_mime: String,
    pub encoding: Option<String>,
    pub title: Option<String>,
    pub bounds: BoundsIn,
    pub preserve: PreserveIn,
    pub tolerance: ToleranceIn,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ConversionRequest {
    pub criterion: CriterionRef,
    pub inputs: Vec<InputRef>,
    pub agent_id: String,
    pub skill_key: Option<String>,
    pub location: String,
    pub limits: Option<LimitsIn>,
    pub conversion: ConversionIn,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_sha256: Option<String>,
}

fn issue(path: &str, message: &str) -> Value {
    crate::tenants::issue(path, message)
}

/// Whether a request body is a conversion request (it names a `conversion` extension).
pub(super) fn claims(obj: &serde_json::Map<String, Value>) -> bool {
    obj.contains_key("conversion")
}

/// The validated conversion spec.
pub(in crate::resources) fn spec_of(c: &ConversionIn) -> Result<Spec, Vec<Value>> {
    let mut errors = Vec::new();
    let profile = Profile::parse(&c.profile);
    match profile {
        None => errors.push(issue("conversion.profile", "Expected markdown_to_pdf, pdf_to_markdown or markdown_to_docx.")),
        Some(p) => {
            if c.source_mime != p.source_mime() {
                errors.push(issue("conversion.sourceMime", &format!("This profile converts from {}.", p.source_mime())));
            }
            let want = (p.source_mime() == MARKDOWN_MIME).then_some("utf-8");
            if c.encoding.as_deref() != want {
                errors.push(issue(
                    "conversion.encoding",
                    if want.is_some() { "Markdown sources are read as utf-8." } else { "A PDF source has no text encoding; send null." },
                ));
            }
        }
    }
    if let Some(t) = &c.title {
        let n = t.chars().count();
        if n == 0 || n > 200 || t.trim() != t {
            errors.push(issue("conversion.title", "Expected 1 to 200 characters without surrounding spaces."));
        }
    }
    if !(1..=200).contains(&c.bounds.max_pages) {
        errors.push(issue("conversion.bounds.maxPages", "Expected 1 to 200."));
    }
    if !(1..=5000).contains(&c.bounds.max_elements) {
        errors.push(issue("conversion.bounds.maxElements", "Expected 1 to 5000."));
    }
    if c.tolerance.max_text_loss_permille > 1000 {
        errors.push(issue("conversion.tolerance.maxTextLossPermille", "Expected 0 to 1000."));
    }
    match profile {
        Some(profile) if errors.is_empty() => Ok(Spec {
            profile,
            title: c.title.clone(),
            max_pages: c.bounds.max_pages as usize,
            max_elements: c.bounds.max_elements as usize,
            preserve: Preserve {
                text_order: c.preserve.text_order,
                headings: c.preserve.headings,
                links: c.preserve.links,
                tables: c.preserve.tables,
                images: c.preserve.images,
            },
            max_text_loss_permille: c.tolerance.max_text_loss_permille,
        }),
        _ => Err(errors),
    }
}

/// Parse and structurally validate a conversion body; `confirm` requires `previewSha256`.
fn parse_body(obj: &serde_json::Map<String, Value>, confirm: bool) -> Result<ConversionRequest, Problem> {
    let r: ConversionRequest = serde_json::from_value(Value::Object(obj.clone()))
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
            (l.max_input_bytes, 1, 5_242_880, "limits.maxInputBytes"),
            (l.max_rows, 1, 10_000, "limits.maxRows"),
            (l.max_output_bytes, 1024, 5_242_880, "limits.maxOutputBytes"),
            (l.timeout_seconds, 1, 60, "limits.timeoutSeconds"),
        ] {
            if v.is_some_and(|v| v < lo || v > hi) {
                errors.push(issue(path, &format!("Expected {lo} to {hi}.")));
            }
        }
    }
    if let Err(mut e) = spec_of(&r.conversion) {
        errors.append(&mut e);
    }
    match (&r.preview_sha256, confirm) {
        (Some(s), true) if super::super::input::content_digest(s) => {}
        (_, true) => errors.push(issue("previewSha256", "Invalid string: must match pattern")),
        (Some(_), false) => errors.push(issue("(body)", "Unrecognized key: \"previewSha256\"")),
        (None, false) => {}
    }
    if !errors.is_empty() {
        return Err(super::super::input::invalid(errors));
    }
    Ok(r)
}

fn unqualified(detail: String) -> Problem {
    Problem::CodedConflict("artifact_production_route_unqualified", detail, None)
}

/// Requested preservations the stated losses break (validation will fail for each).
fn conflicts(spec: &Spec, s: &producer::Screened) -> Vec<String> {
    let has = |k: &str| s.losses.iter().any(|l| l.kind == k);
    let mut out = Vec::new();
    if spec.preserve.images && s.images > 0 {
        out.push(format!("Images were requested, but {} source image(s) cannot be carried.", s.images));
    }
    if spec.preserve.links && has("link_not_annotated") {
        out.push("Links were requested, but some link targets are not absolute http, https or mailto links.".into());
    }
    if spec.preserve.tables && spec.profile == Profile::PdfToMarkdown {
        out.push("Tables were requested, but a PDF carries no table structure this converter can detect.".into());
    }
    if spec.preserve.text_order && spec.max_text_loss_permille < 1000 && has("missing_glyph") {
        out.push("Some characters have no glyph in the standard PDF faces; text-order fidelity may fall below the tolerance.".into());
    }
    out
}

struct Plan {
    company: String,
    project: String,
    limits: Limits,
    inputs: Vec<(String, SourceRevision, usize)>,
    skill_version: Option<String>,
    preview: Value,
    preview_sha256: String,
    spec: Spec,
}

/// Resolve every reviewed value of a conversion request in the caller's transaction.
async fn plan(ctx: &mut TenantScope, task: &str, r: &ConversionRequest) -> Result<Plan, Problem> {
    let spec = spec_of(&r.conversion).map_err(super::super::input::invalid)?;
    let limits = limits_of(r.limits.as_ref());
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
        return Err(unqualified(
            "No converter is qualified on a private worker yet. Nothing was converted, and nothing runs on the platform instead.".into(),
        ));
    }
    if spec.profile == Profile::MarkdownToDocx {
        return Err(unqualified(
            "Markdown to editable DOCX is not qualified here yet: it needs the Word writer (23c) and an independent edit/reopen qualification. Nothing was converted.".into(),
        ));
    }
    if r.inputs.len() > 1 {
        return Err(unavailable("join_not_supported", "A conversion reads one source; combining several inputs is not qualified."));
    }
    let mut inputs = Vec::new();
    let mut input_dtos = Vec::new();
    let mut company = String::new();
    let mut project = String::new();
    let mut screened = None;
    for inp in &r.inputs {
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
                    format!(
                        "The task moved past version {} since this was prepared. Nothing was converted; review it again.",
                        r.criterion.task_version
                    ),
                ));
            }
            Err(("denied", _)) => return Err(Problem::ForbiddenDetail("You may no longer read this source, so nothing was converted.")),
            Err((state, reason)) => {
                return Err(unavailable(
                    reason.unwrap_or(state),
                    "This source is not available for this criterion (missing, mismatched or outside the platform). Nothing was converted.",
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
                    "This source was produced on a private worker pool and stays on that route; no converter is qualified there. Nothing was converted.".into(),
                ));
            }
        }
        let bytes = read_bytes(ctx, &rev)
            .await?
            .ok_or_else(|| unavailable("mismatched", "The source's bytes no longer match their recorded digest. Nothing was converted."))?;
        let sc = producer::screen(&spec, &bytes, &limits).map_err(|e| unavailable(e.reason, e.detail))?;
        input_dtos.push(json!({"evidenceId":inp.evidence_id,"source":rev.dto(),"bytes":bytes.len(),
            "detected":{"mime":sc.detected,"pages":if spec.profile == Profile::PdfToMarkdown { sc.pages } else { None },
                "elements":sc.elements,"headings":sc.headings,"links":sc.links,"tables":sc.tables,"images":sc.images}}));
        inputs.push((inp.evidence_id.clone(), rev, bytes.len()));
        screened = Some(sc);
    }
    let screened = screened.ok_or(Problem::Internal)?;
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
            "{agent_name} works on a private worker pool; no converter is qualified there yet, so nothing runs on the platform instead."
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
    let (role, mime, _) = spec.profile.target();
    let checks: Vec<Value> = validator::CHECKS.iter().map(|(id, label)| json!({"id":id,"label":label})).collect();
    let preview = json!({
        "taskId":task,"taskTitle":title,"taskVersion":r.criterion.task_version,
        "criterion":{"position":r.criterion.position,"text":r.criterion.criterion},
        "format":"conversion","inputs":input_dtos,
        "employee":{"id":r.agent_id,"name":agent_name},
        "skill":r.skill_key.as_ref().map(|k| json!({"key":k,"versionId":skill_version})),
        "location":LOCATION,
        "producer":{"build":PRODUCER_BUILD,"writer":spec.profile.writer()},
        "validator":{"build":VALIDATOR_BUILD},
        "limits":limits_json(&limits),
        "conversion":serde_json::to_value(&r.conversion).map_err(|_| Problem::Internal)?,
        "target":{"role":role,"mime":mime,"pages":if spec.profile == Profile::MarkdownToPdf { screened.pages } else { None }},
        "acceptance":{"operation":spec.profile.acceptance()},
        "expectedLosses":losses_json(&screened.losses),
        "conflicts":conflicts(&spec, &screened),
        "checks":checks,
    });
    let preview_sha256 = digest(serde_json::to_string(&preview).map_err(|_| Problem::Internal)?.as_bytes());
    Ok(Plan { company, project, limits, inputs, skill_version, preview, preview_sha256, spec })
}

/// POST …/preview with a `conversion` body.
pub(super) async fn preview(app: &App, headers: &HeaderMap, key: &str, obj: serde_json::Map<String, Value>) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "task.write").await?;
    let task = uuid_param("taskId", key)?;
    let r = parse_body(&obj, false)?;
    let p = plan(&mut ctx, &task, &r).await?;
    ctx.tx.commit().await?;
    let mut dto = p.preview;
    dto["previewSha256"] = json!(p.preview_sha256);
    Ok((super::HEADERS, Entity(dto)).into_response())
}

/// POST … with a `conversion` body: record the job and its pinned source, then run attempt 1.
pub(super) async fn confirm(app: &App, headers: &HeaderMap, key: &str, obj: serde_json::Map<String, Value>) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "task.write").await?;
    let task = uuid_param("taskId", key)?;
    let idem = super::idempotency_key(headers)?;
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
        let dto = super::job_dto(&mut ctx, &task, &job).await?;
        ctx.tx.commit().await?;
        return Ok((axum::http::StatusCode::OK, super::HEADERS, Entity(dto)).into_response());
    }
    let p = plan(&mut ctx, &task, &r).await?;
    if Some(&p.preview_sha256) != r.preview_sha256.as_ref() {
        return Err(Problem::Refused(
            axum::http::StatusCode::PRECONDITION_FAILED,
            "artifact_production_preview_stale",
            "What would be converted changed since you reviewed it (source, employee, limits, losses or checks). Nothing was converted; review the preview again.".into(),
        ));
    }
    let spec_json = serde_json::to_value(&r.conversion).map_err(|_| Problem::Internal)?;
    let job: String = sqlx::query_scalar(
        "INSERT INTO artifact_production_jobs
                (tenant_id,company_id,project_id,task_id,task_version,criterion_position,criterion,format,
                 agent_id,skill_key,skill_version_id,location,producer_build,validator_build,limits,spec,
                 preview_sha256,requested_by,idempotency_key,request_sha256)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,'conversion',$8::text::uuid,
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
    .bind(LOCATION)
    .bind(PRODUCER_BUILD)
    .bind(VALIDATOR_BUILD)
    .bind(limits_json(&p.limits).to_string())
    .bind(spec_json.to_string())
    .bind(&p.preview_sha256)
    .bind(&ctx.user)
    .bind(&idem)
    .bind(&request_sha)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let _ = &p.spec;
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
    super::run::attempt(app, headers, &task, &job).await?;
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let dto = super::job_dto(&mut ctx, &task, &job).await?;
    ctx.tx.commit().await?;
    Ok((axum::http::StatusCode::CREATED, super::HEADERS, Entity(dto)).into_response())
}

/// A stored spec (the `spec` column of a conversion job), if `spec_json` is one.
pub(super) fn stored_spec(spec_json: &str) -> Option<Spec> {
    let c: ConversionIn = serde_json::from_str(spec_json).ok()?;
    spec_of(&c).ok()
}

macro_rules! ts {
    ($c:literal) => {
        concat!("to_char(", $c, " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")
    };
}

fn parse_json(s: &str) -> Value {
    serde_json::from_str(s).unwrap_or(Value::Null)
}

/// The job as the API presents it (`ConversionProduction`), or `None` when `job` is not a
/// conversion job.
pub(super) async fn job_dto(ctx: &mut TenantScope, task: &str, job: &str) -> Result<Option<Value>, Problem> {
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
          WHERE j.tenant_id=$1::text::uuid AND j.id=$2::text::uuid AND j.task_id=$3::text::uuid AND j.format='conversion'"
    ))
    .bind(&ctx.tenant)
    .bind(job)
    .bind(task)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let spec_json: String = row.try_get(14)?;
    let profile = stored_spec(&spec_json).map(|s| s.profile).ok_or(Problem::Internal)?;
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
    let outputs = sqlx::query(concat!(
        "SELECT id::text,role,output_key,sha256,size_bytes,mime,producer_build,losses::text,summary::text,attempt,",
        ts!("created_at"),
        "
           FROM artifact_production_outputs WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid
          ORDER BY role, ordinal"
    ))
    .bind(&ctx.tenant)
    .bind(job)
    .fetch_all(&mut *ctx.tx)
    .await?
    .iter()
    .map(|r| {
        Ok(json!({"id":r.try_get::<String,_>(0)?,"role":r.try_get::<String,_>(1)?,"key":r.try_get::<Option<String>,_>(2)?,
            "sha256":r.try_get::<String,_>(3)?,"bytes":r.try_get::<i32,_>(4)?,"mime":r.try_get::<String,_>(5)?,
            "producerBuild":r.try_get::<String,_>(6)?,"losses":parse_json(r.try_get::<&str,_>(7)?),
            "summary":parse_json(r.try_get::<&str,_>(8)?),"attempt":r.try_get::<i32,_>(9)?,
            "createdAt":r.try_get::<String,_>(10)?}))
    })
    .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let delivered: Option<String> = outputs.first().and_then(|o| o["sha256"].as_str().map(str::to_owned));
    let validation = sqlx::query(concat!(
        "SELECT validator_build,outcome,checks::text,expected::text,output_sha256,",
        ts!("created_at"),
        "
           FROM artifact_production_validations WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid
          ORDER BY created_at LIMIT 1"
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
        "SELECT r.id::text,r.reader,r.reader_version,r.operation,r.output_sha256,r.outcome,r.mismatches::text,
                r.observation::text,r.losses::text,r.recorded_by::text,",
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
            "readerVersion":r.try_get::<String,_>(2)?,"operation":r.try_get::<String,_>(3)?,
            "outputSha256":r.try_get::<String,_>(4)?,"outcome":r.try_get::<String,_>(5)?,
            "mismatches":parse_json(r.try_get::<&str,_>(6)?),"observation":parse_json(r.try_get::<&str,_>(7)?),
            "losses":parse_json(r.try_get::<&str,_>(8)?),
            "recordedBy":r.try_get::<String,_>(9)?,"recordedAt":r.try_get::<String,_>(10)?}))
    })
    .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let accepted = receipts.iter().any(|r| {
        r["outcome"] == "passed" && r["operation"] == profile.acceptance() && r["outputSha256"].as_str() == delivered.as_deref()
    });
    let evidence: Option<String> = match &delivered {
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
        "format":"conversion",
        "employee":{"id":row.try_get::<String,_>(6)?,"name":row.try_get::<String,_>(7)?},
        "skill":skill.map(|k| Ok::<_, sqlx::Error>(json!({"key":k,"versionId":row.try_get::<Option<String>,_>(9)?}))).transpose()?,
        "location":row.try_get::<String,_>(10)?,
        "producer":{"build":row.try_get::<String,_>(11)?,"writer":profile.writer()},
        "validator":{"build":row.try_get::<String,_>(12)?},
        "limits":parse_json(row.try_get::<&str,_>(13)?),
        "conversion":parse_json(&spec_json),
        "acceptance":{"operation":profile.acceptance()},
        "previewSha256":row.try_get::<String,_>(15)?,
        "state":shown,"attempt":row.try_get::<i32,_>(17)?,
        "failure":row.try_get::<Option<String>,_>(19)?.map(|reason| Ok::<_, sqlx::Error>(json!({"reason":reason,"detail":row.try_get::<Option<String>,_>(20)?}))).transpose()?,
        "inputs":inputs,"attempts":attempts,"outputs":outputs,
        "validation":validation,"readerReceipts":receipts,
        "independentlyAccepted":accepted,"evidenceId":evidence,
        "createdAt":row.try_get::<String,_>(21)?,"completedAt":row.try_get::<Option<String>,_>(22)?,
    })))
}

type Outcome = (Result<producer::Produced, producer::Refusal>, Option<validator::Validation>);

/// Produce and validate a leased conversion attempt, then complete it under the fence.
pub(super) async fn attempt(app: &App, headers: &HeaderMap, task: &str, job: &str, l: super::run::Leased, spec: Spec) -> Result<bool, Problem> {
    let limits_in: LimitsIn = serde_json::from_str(&l.limits).map_err(|_| Problem::Internal)?;
    let limits = limits_of(Some(&limits_in));
    let source = l.source.clone();
    let spec2 = spec.clone();
    let work = tokio::task::spawn_blocking(move || {
        let produced = producer::produce(&spec2, &source, &limits);
        let validation = produced.as_ref().ok().map(|p| validator::validate(&spec2, &source, &p.bytes, limits.max_output_bytes));
        (produced, validation)
    });
    let outcome = match tokio::time::timeout(std::time::Duration::from_secs(u64::from(limits.timeout_seconds)), work).await {
        Ok(Ok(r)) => Some(r),
        _ => None,
    };
    complete(app, headers, task, job, &l, &spec, outcome).await?;
    Ok(true)
}

async fn complete(
    app: &App,
    headers: &HeaderMap,
    task: &str,
    job: &str,
    l: &super::run::Leased,
    spec: &Spec,
    outcome: Option<Outcome>,
) -> Result<(), Problem> {
    let mut ctx = scope(app, headers, None, "task.write").await?;
    // The shared fence: only the attempt holding the live lease may complete the job.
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
            super::run::fail(&mut ctx, job, l.attempt, "timed_out", "The converter did not finish within the job's time limit.").await?;
            ctx.tx.commit().await?;
            return Ok(());
        }
        Some((Err(r), _)) => {
            super::run::fail(&mut ctx, job, l.attempt, r.reason, &r.detail).await?;
            ctx.tx.commit().await?;
            return Ok(());
        }
        Some((Ok(p), v)) => (p, v.ok_or(Problem::Internal)?),
    };
    let (role, mime, kind) = spec.profile.target();
    let sha = digest(&produced.bytes);
    let artifact: String = sqlx::query_scalar(
        "INSERT INTO artifacts (tenant_id,company_id,kind,content_type,sha256,size_bytes,bytes)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7) RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&l.company)
    .bind(kind)
    .bind(mime)
    .bind(&sha)
    .bind(produced.bytes.len() as i32)
    .bind(&produced.bytes)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let output: String = sqlx::query_scalar(
        "INSERT INTO artifact_production_outputs
                (tenant_id,company_id,job_id,attempt,role,artifact_id,sha256,size_bytes,mime,producer_build,
                 summary,ordinal,output_key,losses)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::uuid,$7,$8,$9,$10,$11::jsonb,0,$12,$13::jsonb)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&l.company)
    .bind(job)
    .bind(l.attempt)
    .bind(role)
    .bind(&artifact)
    .bind(&sha)
    .bind(produced.bytes.len() as i32)
    .bind(mime)
    .bind(PRODUCER_BUILD)
    .bind(produced.summary.to_string())
    .bind(spec.profile.name())
    .bind(losses_json(&produced.losses).to_string())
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
        .bind(
            json!({"jobId":job,"validation":"passed","validator":VALIDATOR_BUILD,"producer":PRODUCER_BUILD,
                "profile":spec.profile.name(),"losses":produced.losses.len()})
            .to_string(),
        )
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
    }
    ctx.tx.commit().await?;
    Ok(())
}

/// The output bytes, through the task (`role` is `pdf` or `markdown`); the job, its digest and
/// every input's read rule are checked again.
pub(super) async fn download(app: &App, headers: &HeaderMap, key: &str, job: &str, role: &str) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let task = uuid_param("taskId", key)?;
    let job = uuid_param("jobId", job)?;
    let row: Option<(String, String, Vec<u8>)> = sqlx::query_as(
        "SELECT o.sha256,o.mime,a.bytes FROM artifact_production_outputs o
           JOIN artifact_production_jobs j ON j.tenant_id=o.tenant_id AND j.id=o.job_id
           JOIN artifacts a ON a.tenant_id=o.tenant_id AND a.id=o.artifact_id
          WHERE o.tenant_id=$1::text::uuid AND o.job_id=$2::text::uuid AND j.task_id=$3::text::uuid
            AND j.format='conversion' AND o.role=$4 AND o.ordinal=0",
    )
    .bind(&ctx.tenant)
    .bind(&job)
    .bind(&task)
    .bind(role)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let (sha, mime, bytes) = row.ok_or(Problem::Missing)?;
    if digest(&bytes) != sha {
        return Err(Problem::Missing);
    }
    let runs: Vec<Option<String>> =
        sqlx::query_scalar("SELECT run_id::text FROM artifact_production_inputs WHERE tenant_id=$1::text::uuid AND job_id=$2::text::uuid")
            .bind(&ctx.tenant)
            .bind(&job)
            .fetch_all(&mut *ctx.tx)
            .await?;
    for run in runs.into_iter().flatten() {
        let visible = sqlx::query("SELECT 1 FROM agent_runs WHERE id=$1::text::uuid").bind(&run).fetch_optional(&mut *ctx.tx).await?.is_some();
        if !visible || !aicos_authz::can(&ctx.role, "run.read") {
            return Err(Problem::ForbiddenDetail("You may no longer read this conversion's source."));
        }
    }
    ctx.tx.commit().await?;
    let short = &job[..8];
    let name = if mime == PDF_MIME { format!("converted-{short}.pdf") } else { format!("converted-{short}.md") };
    Ok((
        super::HEADERS,
        [
            (header::CONTENT_TYPE, mime),
            (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\"")),
            (header::ETAG, format!("\"{sha}\"")),
        ],
        bytes,
    )
        .into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReaderIn {
    name: String,
    version: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PagesIn {
    pages: u32,
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct EditIn {
    find: String,
    replace: String,
    reopened_text: String,
    headings: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase", tag = "operation")]
enum ObservationIn {
    #[serde(rename = "compare_pages")]
    ComparePages { observation: PagesIn },
    #[serde(rename = "edit_reopen")]
    EditReopen { observation: EditIn },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReceiptHead {
    output_sha256: String,
    reader: ReaderIn,
}

/// Whether a receipt body may be a conversion receipt (it names one of its operations).
pub(super) fn claims_receipt(obj: &serde_json::Map<String, Value>) -> bool {
    matches!(obj.get("operation").and_then(Value::as_str), Some("compare_pages" | "edit_reopen"))
}

/// Record what an independent reader showed for the delivered output; the API compares it with
/// the pinned source and the delivered bytes. `None` when `job` is not a conversion job (another
/// format's receipt handler answers).
pub(super) async fn receipt(app: &App, headers: &HeaderMap, key: &str, job: &str, obj: serde_json::Map<String, Value>) -> Result<Option<Response>, Problem> {
    let mut ctx = scope(app, headers, None, "task.review").await?;
    let task = uuid_param("taskId", key)?;
    let job = uuid_param("jobId", job)?;
    let format: Option<String> =
        sqlx::query_scalar("SELECT format FROM artifact_production_jobs WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid AND task_id=$3::text::uuid")
            .bind(&ctx.tenant)
            .bind(&job)
            .bind(&task)
            .fetch_optional(&mut *ctx.tx)
            .await?;
    match format.as_deref() {
        Some("conversion") => {}
        // `compare_pages` is only a conversion receipt: a missing job is this lane's 404.
        None if obj.get("operation").and_then(Value::as_str) == Some("compare_pages") => return Err(Problem::Missing),
        _ => return Ok(None),
    }
    let bad = |e: serde_json::Error| Problem::InvalidInput("Request validation failed", json!([issue("(body)", &e.to_string())]));
    let mut head_obj = obj.clone();
    let op_obj: serde_json::Map<String, Value> =
        ["operation", "observation"].iter().filter_map(|k| head_obj.remove(*k).map(|v| ((*k).to_owned(), v))).collect();
    let mut strict = head_obj.clone();
    strict.retain(|k, _| !matches!(k.as_str(), "outputSha256" | "reader"));
    if let Some(k) = strict.keys().next() {
        return Err(Problem::InvalidInput("Request validation failed", json!([issue("(body)", &format!("Unrecognized key: \"{k}\""))])));
    }
    let head: ReceiptHead = serde_json::from_value(Value::Object(head_obj)).map_err(bad)?;
    let op: ObservationIn = serde_json::from_value(Value::Object(op_obj)).map_err(bad)?;
    let mut errors = Vec::new();
    if !super::super::input::content_digest(&head.output_sha256) {
        errors.push(issue("outputSha256", "Invalid string: must match pattern"));
    }
    for (path, v) in [("reader.name", &head.reader.name), ("reader.version", &head.reader.version)] {
        if v.trim().is_empty() || v.chars().count() > 100 {
            errors.push(issue(path, "Expected 1 to 100 characters."));
        }
    }
    match &op {
        ObservationIn::ComparePages { observation: o } => {
            if o.pages > 1000 || o.text.chars().count() > 400_000 {
                errors.push(issue("observation", "Expected at most 1000 pages and 400000 characters."));
            }
        }
        ObservationIn::EditReopen { observation: o } => {
            if o.find.is_empty() || o.find.chars().count() > 200 || o.replace.chars().count() > 200 {
                errors.push(issue("observation.find", "Expected an edit of 1 to 200 characters."));
            }
            if o.reopened_text.chars().count() > 400_000 || o.headings.len() > 500 || o.headings.iter().any(|h| h.chars().count() > 500) {
                errors.push(issue("observation", "Too much reopened content."));
            }
        }
    }
    if !errors.is_empty() {
        return Err(super::super::input::invalid(errors));
    }
    let found: Option<(String, String, String, String, Vec<u8>)> = sqlx::query_as(
        "SELECT j.company_id::text,o.id::text,o.sha256,j.spec::text,a.bytes
           FROM artifact_production_jobs j
           JOIN artifact_production_outputs o ON o.tenant_id=j.tenant_id AND o.job_id=j.id AND o.ordinal=0
           JOIN artifacts a ON a.tenant_id=o.tenant_id AND a.id=o.artifact_id
          WHERE j.tenant_id=$1::text::uuid AND j.id=$2::text::uuid AND j.task_id=$3::text::uuid AND j.format='conversion'",
    )
    .bind(&ctx.tenant)
    .bind(&job)
    .bind(&task)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some((company, output, sha, spec_json, delivered)) = found else {
        return Err(Problem::CodedConflict(
            "artifact_production_inactive",
            "This job delivered no converted file, so there is nothing for a reader to open.".into(),
            None,
        ));
    };
    if head.output_sha256 != sha {
        return Err(Problem::CodedConflict(
            "artifact_production_inactive",
            "The reader opened a different file than this job delivered (its digest differs). Nothing was recorded.".into(),
            Some(json!([{"path":"outputSha256","message":"Not the delivered output."}])),
        ));
    }
    let spec = stored_spec(&spec_json).ok_or(Problem::Internal)?;
    let source: Vec<u8> = sqlx::query_scalar(
        "SELECT a.bytes FROM artifact_production_inputs i JOIN artifacts a ON a.tenant_id=i.tenant_id AND a.id=i.artifact_id
          WHERE i.tenant_id=$1::text::uuid AND i.job_id=$2::text::uuid ORDER BY i.ordinal LIMIT 1",
    )
    .bind(&ctx.tenant)
    .bind(&job)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let wrong_op = |want: &str| {
        Problem::ValidationDetail(
            format!("This output is accepted by a “{want}” reader receipt."),
            json!([issue("operation", &format!("Expected {want} for this output."))]),
        )
    };
    let (operation, mismatches, observation) = match op {
        ObservationIn::ComparePages { observation: o } => {
            if spec.profile.acceptance() != "compare_pages" {
                return Err(wrong_op(spec.profile.acceptance()));
            }
            let (m, obs) = validator::compare_pages(&spec, &source, &delivered, o.pages, &o.text);
            ("compare_pages", m, obs)
        }
        ObservationIn::EditReopen { observation: o } => {
            if spec.profile.acceptance() != "edit_reopen" {
                return Err(wrong_op(spec.profile.acceptance()));
            }
            let (m, obs) = validator::edit_reopen(&delivered, &o.find, &o.replace, &o.reopened_text, &o.headings)
                .map_err(|e| Problem::ValidationDetail(e, json!([issue("observation.find", "Not found exactly once in the delivered Markdown.")])))?;
            ("edit_reopen", m, obs)
        }
    };
    let losses: Value = match observation["textLossPermille"].as_u64() {
        Some(p) if p > 0 => json!([{"kind":"text_loss","element":"document","detail":format!("{p}‰ of source characters were not in the reader's text.")}]),
        _ => json!([]),
    };
    let outcome = if mismatches.is_empty() { "passed" } else { "failed" };
    sqlx::query(
        "INSERT INTO artifact_production_reader_receipts
                (tenant_id,company_id,job_id,output_id,output_sha256,reader,reader_version,operation,observation,
                 losses,outcome,mismatches,recorded_by)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12::jsonb,$13::text::uuid)",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&job)
    .bind(&output)
    .bind(&sha)
    .bind(head.reader.name.trim())
    .bind(head.reader.version.trim())
    .bind(operation)
    .bind(observation.to_string())
    .bind(losses.to_string())
    .bind(outcome)
    .bind(json!(mismatches).to_string())
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    let dto = super::job_dto(&mut ctx, &task, &job).await?;
    ctx.tx.commit().await?;
    Ok(Some((axum::http::StatusCode::CREATED, super::HEADERS, Entity(dto)).into_response()))
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    pub(in crate::resources) fn spec(profile: Profile) -> Spec {
        Spec {
            profile,
            title: None,
            max_pages: 50,
            max_elements: 2000,
            preserve: Preserve { text_order: true, headings: true, links: true, tables: false, images: false },
            max_text_loss_permille: 0,
        }
    }

    fn body() -> ConversionIn {
        serde_json::from_value(json!({"profile":"markdown_to_pdf","sourceMime":MARKDOWN_MIME,"encoding":"utf-8",
            "title":null,"bounds":{"maxPages":10,"maxElements":100},
            "preserve":{"textOrder":true,"headings":true,"links":true,"tables":true,"images":false},
            "tolerance":{"maxTextLossPermille":5}}))
        .unwrap()
    }

    #[test]
    fn validates_each_profile_separately() {
        assert!(spec_of(&body()).is_ok());
        let mut b = body();
        b.profile = "pdf_to_markdown".into();
        let e = spec_of(&b).err().unwrap();
        assert!(e.iter().any(|i| i["path"] == "conversion.sourceMime"));
        b.source_mime = PDF_MIME.into();
        assert!(spec_of(&b).err().unwrap().iter().any(|i| i["path"] == "conversion.encoding"));
        b.encoding = None;
        assert!(spec_of(&b).is_ok());
        b.profile = "docx_to_pdf".into();
        assert!(spec_of(&b).is_err());
        let mut b = body();
        b.bounds.max_pages = 0;
        b.tolerance.max_text_loss_permille = 1001;
        assert_eq!(spec_of(&b).err().unwrap().len(), 2);
    }

    #[test]
    fn stores_and_reads_back_a_spec() {
        let s = serde_json::to_string(&body()).unwrap();
        assert_eq!(stored_spec(&s).unwrap().profile, Profile::MarkdownToPdf);
        assert!(stored_spec("{\"sheetName\":\"Orders\"}").is_none());
    }
}
