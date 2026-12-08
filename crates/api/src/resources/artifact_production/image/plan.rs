//! The image production request (Cowork 23b): parsed strictly, then resolved into a preview.
//!
//! The shared fields (criterion, pinned inputs, employee/skill, location, limits) mean what they
//! mean for every production format ([`super::super::request`]). The `image` extension names one of
//! four operations. Only `process` (crop, resize and re-encode on the platform, network-denied)
//! has a qualified producer and validator in this build. `generate`, `edit` and `recognize` need a
//! model route that takes or returns image bytes; none is qualified (no adapter sends image input,
//! ADR-0225, and no operation returns images), so they are refused after every reviewed value is
//! resolved, before anything is reserved, sent or charged.
use super::super::super::artifact_derivatives::source::{SourceRevision, authorize, digest, read_bytes};
use super::super::super::tasks::criterion_evidence::Selection;
use super::super::request::{CriterionRef, InputRef, LOCATION, unavailable};
use super::producer::{self, Fit, Format, ImageLimits, Rect, Resize, Steps};
use super::validator;
use super::*;

pub(super) const DEFAULT_LIMITS: ImageLimits = ImageLimits {
    max_input_bytes: 5_242_880,
    max_pixels: 16_777_216,
    max_output_bytes: 5_242_880,
    timeout_seconds: 60,
};

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct LimitsIn {
    pub max_input_bytes: Option<u64>,
    pub max_pixels: Option<u64>,
    pub max_output_bytes: Option<u64>,
    pub timeout_seconds: Option<u64>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct RectIn {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct ResizeIn {
    pub width: u32,
    pub height: u32,
    pub fit: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct ProcessIn {
    pub crop: Option<RectIn>,
    pub resize: Option<ResizeIn>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct OutputIn {
    pub format: String,
    pub quality: Option<u32>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct GenerateIn {
    pub width: u32,
    pub height: u32,
    pub count: u32,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct MaskIn {
    pub input: u32,
    pub mask: u32,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct ModelIn {
    pub route_id: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct ConsentIn {
    pub input: u32,
    pub consent_sha256: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct SpendIn {
    pub per_image_max_micros: u64,
    pub batch_max_micros: u64,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct DimsIn {
    pub width: u32,
    pub height: u32,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct ImageSpecIn {
    pub operation: String,
    pub instruction: Option<String>,
    pub masks: Vec<MaskIn>,
    pub process: Option<ProcessIn>,
    pub output: Option<OutputIn>,
    pub generate: Option<GenerateIn>,
    pub model: Option<ModelIn>,
    pub consent: Vec<ConsentIn>,
    pub spend: Option<SpendIn>,
    pub expected: Option<DimsIn>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct ImageRequest {
    pub criterion: CriterionRef,
    pub inputs: Vec<InputRef>,
    pub agent_id: String,
    pub skill_key: Option<String>,
    pub location: String,
    pub limits: Option<LimitsIn>,
    pub image: ImageSpecIn,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_sha256: Option<String>,
}

fn issue(path: &str, message: &str) -> Value {
    crate::tenants::issue(path, message)
}

const MODEL_OPERATIONS: [&str; 3] = ["generate", "edit", "recognize"];

/// Parse and structurally validate the body; `confirm` requires `previewSha256`.
pub(super) fn parse_body(obj: &serde_json::Map<String, Value>, confirm: bool) -> Result<ImageRequest, Problem> {
    let r: ImageRequest = serde_json::from_value(Value::Object(obj.clone())).map_err(|e| {
        Problem::InvalidInput("Request validation failed", json!([issue("(body)", &e.to_string())]))
    })?;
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
    let mut seen = std::collections::HashSet::new();
    for (i, inp) in r.inputs.iter().enumerate() {
        if crate::http::parsed_uuid(&inp.evidence_id).is_none() {
            errors.push(issue(&format!("inputs.{i}.evidenceId"), "Invalid UUID"));
        } else if !seen.insert(inp.evidence_id.to_ascii_lowercase()) {
            errors.push(issue(&format!("inputs.{i}.evidenceId"), "Each input appears once."));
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
        let bound = |v: Option<u64>, lo: u64, hi: u64, path: &str, errors: &mut Vec<Value>| {
            if v.is_some_and(|v| v < lo || v > hi) {
                errors.push(issue(path, &format!("Expected {lo} to {hi}.")));
            }
        };
        bound(l.max_input_bytes, 1, 5_242_880, "limits.maxInputBytes", &mut errors);
        bound(l.max_pixels, 1, 16_777_216, "limits.maxPixels", &mut errors);
        bound(l.max_output_bytes, 1024, 5_242_880, "limits.maxOutputBytes", &mut errors);
        bound(l.timeout_seconds, 1, 60, "limits.timeoutSeconds", &mut errors);
    }
    errors.extend(spec_issues(&r.image, r.inputs.len()));
    match (&r.preview_sha256, confirm) {
        (Some(s), true) if super::super::super::input::content_digest(s) => {}
        (_, true) => errors.push(issue("previewSha256", "Invalid string: must match pattern")),
        (Some(_), false) => errors.push(issue("(body)", "Unrecognized key: \"previewSha256\"")),
        (None, false) => {}
    }
    if !errors.is_empty() {
        return Err(super::super::super::input::invalid(errors));
    }
    Ok(r)
}

fn spec_issues(s: &ImageSpecIn, inputs: usize) -> Vec<Value> {
    let mut e = Vec::new();
    let op = s.operation.as_str();
    let model = MODEL_OPERATIONS.contains(&op);
    if op != "process" && !model {
        e.push(issue("image.operation", "Expected process, generate, edit or recognize."));
        return e;
    }
    let side = |v: u32| (1..=producer::MAX_DIMENSION).contains(&v);
    match (&s.instruction, model) {
        (Some(t), true) if !t.trim().is_empty() && t.chars().count() <= 4000 => {}
        (_, true) => e.push(issue("image.instruction", "Describe what to generate, change or read (1 to 4000 characters).")),
        (Some(_), false) => e.push(issue("image.instruction", "Processing takes no instruction.")),
        (None, false) => {}
    }
    if op == "process" {
        match &s.process {
            None => e.push(issue("image.process", "Name a crop, a resize or both (or neither, to convert only).")),
            Some(p) => {
                if let Some(c) = &p.crop
                    && (!side(c.width) || !side(c.height) || c.x >= producer::MAX_DIMENSION || c.y >= producer::MAX_DIMENSION)
                {
                    e.push(issue("image.process.crop", "Expected a rectangle of 1 to 8192 pixels a side inside the image."));
                }
                if let Some(r) = &p.resize {
                    if !side(r.width) || !side(r.height) {
                        e.push(issue("image.process.resize", "Expected 1 to 8192 pixels a side."));
                    }
                    if !matches!(r.fit.as_str(), "exact" | "inside") {
                        e.push(issue("image.process.resize.fit", "Expected exact or inside."));
                    }
                }
            }
        }
    } else if s.process.is_some() {
        e.push(issue("image.process", "Only processing takes crop and resize steps."));
    }
    match (&s.output, op) {
        (None, "recognize") => {}
        (Some(_), "recognize") => e.push(issue("image.output", "Recognition returns text, not an image.")),
        (None, _) => e.push(issue("image.output", "Choose the output format.")),
        (Some(o), _) => match (o.format.as_str(), o.quality) {
            ("png", None) => {}
            ("png", Some(_)) => e.push(issue("image.output.quality", "PNG takes no quality.")),
            ("jpeg", Some(q)) if (50..=100).contains(&q) => {}
            ("jpeg", _) => e.push(issue("image.output.quality", "Expected a JPEG quality of 50 to 100.")),
            _ => e.push(issue("image.output.format", "Expected png or jpeg.")),
        },
    }
    match (&s.generate, op) {
        (Some(g), "generate") => {
            if !side(g.width) || !side(g.height) || !(1..=4).contains(&g.count) {
                e.push(issue("image.generate", "Expected 1 to 8192 pixels a side and 1 to 4 images."));
            }
        }
        (None, "generate") => e.push(issue("image.generate", "Name the size and number of images.")),
        (Some(_), _) => e.push(issue("image.generate", "Only generation takes a size and count.")),
        (None, _) => {}
    }
    if op == "edit" {
        if s.masks.len() > 2 {
            e.push(issue("image.masks", "Expected at most 2 masks."));
        }
        for (i, m) in s.masks.iter().enumerate() {
            if m.input as usize >= inputs || m.mask as usize >= inputs || m.input == m.mask {
                e.push(issue(&format!("image.masks.{i}"), "A mask and its image are two different pinned inputs."));
            }
        }
    } else if !s.masks.is_empty() {
        e.push(issue("image.masks", "Only edits take masks."));
    }
    if model {
        match &s.model {
            Some(m) if crate::http::parsed_uuid(&m.route_id).is_some() => {}
            _ => e.push(issue("image.model.routeId", "Choose the model route.")),
        }
        match &s.spend {
            Some(sp) if sp.per_image_max_micros >= 1 && sp.batch_max_micros >= sp.per_image_max_micros
                && sp.batch_max_micros <= 100_000_000 => {}
            _ => e.push(issue("image.spend", "Set a maximum per image and a batch maximum at least as large (at most 100 000 000 micros).")),
        }
        // Consent is given per input, for each input that would leave the platform.
        let given: std::collections::BTreeSet<u32> = s.consent.iter().map(|c| c.input).collect();
        if given.len() != s.consent.len() || given.len() != inputs || given.iter().any(|&i| i as usize >= inputs) {
            e.push(issue("image.consent", "Give consent once for every input sent to the model."));
        }
        for (i, c) in s.consent.iter().enumerate() {
            if !super::super::super::input::content_digest(&c.consent_sha256) {
                e.push(issue(&format!("image.consent.{i}.consentSha256"), "Invalid string: must match pattern"));
            }
        }
    } else {
        if s.model.is_some() {
            e.push(issue("image.model", "Processing calls no model."));
        }
        if s.spend.is_some() {
            e.push(issue("image.spend", "Processing is not charged."));
        }
        if !s.consent.is_empty() {
            e.push(issue("image.consent", "Processing sends nothing off the platform."));
        }
    }
    if let Some(d) = &s.expected {
        if !side(d.width) || !side(d.height) {
            e.push(issue("image.expected", "Expected 1 to 8192 pixels a side."));
        }
        if op == "recognize" {
            e.push(issue("image.expected", "Recognition returns text."));
        }
    }
    e
}

/// The processing steps of a validated `process` request.
pub(super) fn steps_of(s: &ImageSpecIn) -> Option<Steps> {
    let p = s.process.as_ref()?;
    let o = s.output.as_ref()?;
    Some(Steps {
        crop: p.crop.as_ref().map(|c| Rect { x: c.x, y: c.y, width: c.width, height: c.height }),
        resize: p.resize.as_ref().map(|r| Resize {
            width: r.width,
            height: r.height,
            fit: if r.fit == "exact" { Fit::Exact } else { Fit::Inside },
        }),
        format: Format::parse(&o.format)?,
        quality: o.quality.unwrap_or(90).clamp(1, 100) as u8,
    })
}

pub(super) fn limits_of(l: Option<&LimitsIn>) -> ImageLimits {
    let d = DEFAULT_LIMITS;
    match l {
        None => d,
        Some(l) => ImageLimits {
            max_input_bytes: l.max_input_bytes.map_or(d.max_input_bytes, |v| v as usize),
            max_pixels: l.max_pixels.unwrap_or(d.max_pixels),
            max_output_bytes: l.max_output_bytes.map_or(d.max_output_bytes, |v| v as usize),
            timeout_seconds: l.timeout_seconds.map_or(d.timeout_seconds, |v| v as u32),
        },
    }
}

pub(super) fn limits_json(l: &ImageLimits) -> Value {
    json!({"maxInputBytes":l.max_input_bytes,"maxPixels":l.max_pixels,
        "maxOutputBytes":l.max_output_bytes,"timeoutSeconds":l.timeout_seconds})
}

fn unqualified(code: &str, detail: impl Into<String>) -> Problem {
    Problem::CodedConflict(
        "artifact_production_route_unqualified",
        detail.into(),
        Some(json!([{"path":"(reason)","message":code}])),
    )
}

/// Why a model operation has no qualified route in this build (stated, never simulated).
pub(super) fn model_unavailable(op: &str) -> (&'static str, String) {
    let input_sendable = aicos_models::capability::Operation::ImageInput.sendable();
    match op {
        "generate" => (
            "image_generation_unavailable",
            "No model route in this build returns images, so nothing can generate one. Nothing was reserved, sent or charged.".into(),
        ),
        _ if !input_sendable => (
            if op == "edit" { "image_edit_unavailable" } else { "image_recognition_unavailable" },
            format!(
                "No model adapter in this build sends image bytes (image input is not sendable), so no route is qualified to {}. Nothing was reserved, sent or charged.",
                if op == "edit" { "edit an image" } else { "read text from an image" }
            ),
        ),
        _ => (
            if op == "edit" { "image_edit_unavailable" } else { "image_recognition_unavailable" },
            "Image model operations are not wired to a producer and validator in this build. Nothing was reserved, sent or charged.".into(),
        ),
    }
}

/// A resolved, reviewable image production plan.
pub(super) struct Plan {
    pub company: String,
    pub project: String,
    pub limits: ImageLimits,
    pub inputs: Vec<(String, SourceRevision, usize)>,
    pub skill_version: Option<String>,
    pub preview: Value,
    pub preview_sha256: String,
}

/// Resolve every reviewed value of a request; refuse unqualified operations last.
pub(super) async fn plan(ctx: &mut TenantScope, task: &str, r: &ImageRequest) -> Result<Plan, Problem> {
    let limits = limits_of(r.limits.as_ref());
    let state: Option<(String, String)> = sqlx::query_as(
        "SELECT state, title FROM tasks WHERE id=$1::text::uuid AND tenant_id=$2::text::uuid",
    )
    .bind(task)
    .bind(&ctx.tenant)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let (state, title) = state.ok_or(Problem::Missing)?;
    if matches!(state.as_str(), "accepted" | "cancelled" | "failed") {
        return Err(unavailable("task_closed", format!("The task is {state}; nothing is produced for it now.")));
    }
    let steps = steps_of(&r.image);
    let mut inputs = Vec::new();
    let mut input_dtos = Vec::new();
    let mut items = Vec::new();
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
                    format!(
                        "The task moved past version {} since this was prepared (input {}). Nothing was produced; review it again.",
                        r.criterion.task_version,
                        i + 1
                    ),
                ));
            }
            Err(("denied", _)) => {
                return Err(Problem::ForbiddenDetail("You may no longer read this input, so nothing was produced."));
            }
            Err((state, reason)) => {
                return Err(unavailable(
                    reason.unwrap_or(state),
                    format!(
                        "Input {} is not available for this criterion (missing, mismatched or outside the platform). Nothing was produced.",
                        i + 1
                    ),
                ));
            }
        };
        if let Some(run) = &rev.run {
            let pool: Option<Option<String>> = sqlx::query_scalar(
                "SELECT worker_pool_id::text FROM agent_runs WHERE id=$1::text::uuid",
            )
            .bind(run)
            .fetch_optional(&mut *ctx.tx)
            .await?;
            if pool.flatten().is_some() {
                return Err(unqualified(
                    "private_input",
                    format!("Input {} was produced on a private worker pool and stays on that route; no image producer is qualified there, and the platform is not used instead. Nothing was produced.", i + 1),
                ));
            }
        }
        let bytes = read_bytes(ctx, &rev).await?.ok_or_else(|| {
            unavailable("mismatched", format!("Input {}'s bytes no longer match their recorded digest. Nothing was produced.", i + 1))
        })?;
        let probe = producer::probe(&bytes, &limits)
            .map_err(|e| unavailable(e.reason, format!("Input {}: {}", i + 1, e.detail)))?;
        if let Some(steps) = &steps {
            let (w, h) = producer::planned(probe.width, probe.height, steps, &limits)
                .map_err(|e| unavailable(e.reason, format!("Input {}: {}", i + 1, e.detail)))?;
            if let Some(d) = &r.image.expected
                && (d.width, d.height) != (w, h)
            {
                return Err(Problem::ValidationDetail(
                    format!("Input {} would become {w}×{h}, not the expected {}×{}.", i + 1, d.width, d.height),
                    json!([issue("image.expected", "Does not match the requested steps.")]),
                ));
            }
            items.push(json!({"input":i,"output":{"format":steps.format.name(),"mime":steps.format.mime(),
                "width":w,"height":h},"losses":producer::losses(&probe, steps)}));
        }
        input_dtos.push(json!({"evidenceId":inp.evidence_id,"source":rev.dto(),"bytes":bytes.len(),
            "image":{"format":probe.format.name(),"width":probe.width,"height":probe.height}}));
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
    if r.location != LOCATION || pool.is_some() {
        return Err(unqualified(
            "private_route",
            format!("No image producer is qualified on {agent_name}'s private worker route, and a private request never falls back to the platform or a cloud model. Nothing was produced."),
        ));
    }
    if MODEL_OPERATIONS.contains(&r.image.operation.as_str()) {
        let (code, detail) = model_unavailable(&r.image.operation);
        return Err(unqualified(code, detail));
    }
    let steps = steps.ok_or(Problem::Internal)?;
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
    let checks: Vec<Value> = validator::CHECKS
        .iter()
        .map(|(id, label)| json!({"id":id,"label":label}))
        .collect();
    let preview = json!({
        "taskId":task,"taskTitle":title,"taskVersion":r.criterion.task_version,
        "criterion":{"position":r.criterion.position,"text":r.criterion.criterion},
        "format":"image","operation":"process","inputs":input_dtos,
        "employee":{"id":r.agent_id,"name":agent_name},
        "skill":r.skill_key.as_ref().map(|k| json!({"key":k,"versionId":skill_version})),
        "location":LOCATION,
        "producer":{"build":PRODUCER_BUILD,"library":LIBRARY},
        "validator":{"build":VALIDATOR_BUILD,"decoder":DECODER},
        "limits":limits_json(&limits),
        "image":serde_json::to_value(&r.image).map_err(|_| Problem::Internal)?,
        "items":items,
        "destination":{"location":LOCATION,"detail":DESTINATION},
        "charge":{"route":null,"estimateMicros":0,"perImageMaxMicros":0,"batchMaxMicros":0,
            "detail":"Processing runs on the platform without a model call, so nothing is reserved or charged."},
        "checks":checks,
        "steps":describe(&steps),
    });
    let preview_sha256 = digest(serde_json::to_string(&preview).map_err(|_| Problem::Internal)?.as_bytes());
    Ok(Plan { company, project, limits, inputs, skill_version, preview, preview_sha256 })
}

/// The steps in words, in the order they run (shown in the preview and recorded as lineage).
pub(super) fn describe(s: &Steps) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(c) = s.crop {
        out.push(format!("crop {}×{} at ({}, {})", c.width, c.height, c.x, c.y));
    }
    if let Some(r) = s.resize {
        out.push(match r.fit {
            Fit::Exact => format!("resize to exactly {}×{}", r.width, r.height),
            Fit::Inside => format!("resize to fit inside {}×{}", r.width, r.height),
        });
    }
    out.push(match s.format {
        Format::Png => "encode as PNG".to_owned(),
        Format::Jpeg => format!("encode as JPEG at quality {}", s.quality),
    });
    out
}
