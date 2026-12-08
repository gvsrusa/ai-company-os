//! The Word production request (ADR-0238 addendum): parsed strictly, then resolved into a preview.
//!
//! The shared job fields (criterion, inputs, employee, skill, location, limits) carry the 23a
//! meaning; the `word` extension names the document. Every reviewed value is resolved in the
//! caller's transaction, each input re-read and re-hashed, and the preview digested.
use super::super::super::artifact_derivatives::source::{SourceRevision, authorize, digest, read_bytes};
use super::super::super::tasks::criterion_evidence::Selection;
use super::super::request::{CriterionRef, InputRef, LOCATION, unavailable};
use super::{
    COLUMNS_MAX, DOCX_MIME, DocKind, FIELDS_MAX, Field, FieldType, Limits, PARAGRAPHS_MAX,
    PRODUCER_BUILD, ROWS_MAX, SECTIONS_MAX, Section, Spec, Table, VALIDATOR_BUILD, WRITER,
    iso_date, producer, stable_id, validator,
};
use crate::resources::*;

pub(in crate::resources::artifact_production) const DEFAULT_LIMITS: Limits = Limits {
    max_input_bytes: 5_242_880,
    max_output_bytes: 5_242_880,
    timeout_seconds: 60,
};

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources::artifact_production) struct LimitsIn {
    pub max_input_bytes: Option<u64>,
    pub max_output_bytes: Option<u64>,
    pub timeout_seconds: Option<u64>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources::artifact_production) struct TableIn {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<String>>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources::artifact_production) struct SectionIn {
    pub id: String,
    pub heading: String,
    pub level: u8,
    pub paragraphs: Vec<String>,
    pub from_source: Option<String>,
    pub table: Option<TableIn>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources::artifact_production) struct FieldIn {
    pub id: String,
    pub label: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub required: bool,
    pub default: Option<String>,
    pub options: Option<Vec<String>>,
    pub max_length: Option<u32>,
    pub section_id: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources::artifact_production) struct WordIn {
    pub kind: String,
    pub title: String,
    pub sections: Vec<SectionIn>,
    pub fields: Vec<FieldIn>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources::artifact_production) struct WordRequest {
    pub criterion: CriterionRef,
    pub inputs: Vec<InputRef>,
    pub agent_id: String,
    pub skill_key: Option<String>,
    pub location: String,
    pub limits: Option<LimitsIn>,
    pub word: WordIn,
    /// Confirm only: the digest of the preview the person reviewed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_sha256: Option<String>,
}

fn issue(path: &str, message: &str) -> Value {
    crate::tenants::issue(path, message)
}

/// Text the package can carry: 1..=max characters, no control characters, no surrounding spaces.
fn text_ok(s: &str, max: usize) -> bool {
    let n = s.chars().count();
    (1..=max).contains(&n) && !s.chars().any(char::is_control) && s.trim() == s
}

/// Cell or default text: 0..=max characters without control characters.
fn cell_ok(s: &str, max: usize) -> bool {
    s.chars().count() <= max && !s.chars().any(char::is_control)
}

/// Parse and structurally validate the body; `confirm` requires `previewSha256`.
pub(in crate::resources::artifact_production) fn parse_body(
    obj: &serde_json::Map<String, Value>,
    confirm: bool,
) -> Result<WordRequest, Problem> {
    let r: WordRequest = serde_json::from_value(Value::Object(obj.clone())).map_err(|e| {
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
    if r.inputs.is_empty() || r.inputs.len() > 2 {
        errors.push(issue("inputs", "Expected 1 or 2 inputs: a text source, a DOCX template, or one of each."));
    }
    let mut seen_inputs = std::collections::HashSet::new();
    for (i, inp) in r.inputs.iter().enumerate() {
        if crate::http::parsed_uuid(&inp.evidence_id).is_none() {
            errors.push(issue(&format!("inputs.{i}.evidenceId"), "Invalid UUID"));
        } else if !seen_inputs.insert(inp.evidence_id.to_ascii_lowercase()) {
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
            if let Some(v) = v {
                if v < lo || v > hi {
                    errors.push(issue(path, &format!("Expected {lo} to {hi}.")));
                }
            }
        };
        bound(l.max_input_bytes, 1, 5_242_880, "limits.maxInputBytes", &mut errors);
        bound(l.max_output_bytes, 1024, 5_242_880, "limits.maxOutputBytes", &mut errors);
        bound(l.timeout_seconds, 1, 60, "limits.timeoutSeconds", &mut errors);
    }
    if let Err(mut e) = spec_of(&r.word) {
        errors.append(&mut e);
    }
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

/// The validated `word` extension as the producer's and validator's `Spec`.
pub(in crate::resources::artifact_production) fn spec_of(w: &WordIn) -> Result<Spec, Vec<Value>> {
    let mut errors = Vec::new();
    let kind = DocKind::parse(&w.kind);
    if kind.is_none() {
        errors.push(issue("word.kind", "Expected document or form."));
    }
    if !text_ok(&w.title, 200) {
        errors.push(issue("word.title", "Expected 1 to 200 characters without control characters or surrounding spaces."));
    }
    if w.sections.is_empty() || w.sections.len() > SECTIONS_MAX {
        errors.push(issue("word.sections", &format!("Expected 1 to {SECTIONS_MAX} sections.")));
    }
    let mut ids = std::collections::HashSet::new();
    let mut sections = Vec::new();
    for (i, s) in w.sections.iter().enumerate() {
        let at = |k: &str| format!("word.sections.{i}.{k}");
        if !stable_id(&s.id) {
            errors.push(issue(&at("id"), "Expected a stable id: a lower-case letter, then up to 31 lower-case letters, digits or underscores."));
        } else if !ids.insert(s.id.clone()) {
            errors.push(issue(&at("id"), "Each section and field id appears once."));
        }
        if !text_ok(&s.heading, 200) {
            errors.push(issue(&at("heading"), "Expected 1 to 200 characters without control characters or surrounding spaces."));
        }
        if !(1..=3).contains(&s.level) {
            errors.push(issue(&at("level"), "Expected 1 to 3."));
        }
        if s.paragraphs.len() > PARAGRAPHS_MAX {
            errors.push(issue(&at("paragraphs"), &format!("Expected at most {PARAGRAPHS_MAX} paragraphs.")));
        }
        for (j, p) in s.paragraphs.iter().enumerate() {
            if !text_ok(p, 4000) {
                errors.push(issue(&format!("word.sections.{i}.paragraphs.{j}"), "Expected 1 to 4000 characters without control characters or surrounding spaces."));
            }
        }
        if let Some(f) = &s.from_source {
            if !text_ok(f, 200) {
                errors.push(issue(&at("fromSource"), "Name one heading of the text source."));
            }
        }
        let table = match &s.table {
            None => None,
            Some(t) => {
                if t.columns.is_empty() || t.columns.len() > COLUMNS_MAX {
                    errors.push(issue(&at("table.columns"), &format!("Expected 1 to {COLUMNS_MAX} columns.")));
                }
                if t.columns.iter().any(|c| !text_ok(c, 100)) {
                    errors.push(issue(&at("table.columns"), "Each column header is 1 to 100 characters."));
                }
                if t.rows.len() > ROWS_MAX {
                    errors.push(issue(&at("table.rows"), &format!("Expected at most {ROWS_MAX} rows.")));
                }
                for (r, row) in t.rows.iter().enumerate() {
                    if row.len() != t.columns.len() {
                        errors.push(issue(&format!("word.sections.{i}.table.rows.{r}"), "Each row has one cell per column."));
                    }
                    if row.iter().any(|c| !cell_ok(c, 500)) {
                        errors.push(issue(&format!("word.sections.{i}.table.rows.{r}"), "Each cell is at most 500 characters without control characters."));
                    }
                }
                Some(Table { columns: t.columns.clone(), rows: t.rows.clone() })
            }
        };
        sections.push(Section {
            id: s.id.clone(),
            heading: s.heading.clone(),
            level: s.level,
            paragraphs: s.paragraphs.clone(),
            from_source: s.from_source.clone(),
            table,
        });
    }
    if w.fields.len() > FIELDS_MAX {
        errors.push(issue("word.fields", &format!("Expected at most {FIELDS_MAX} fields.")));
    }
    match kind {
        Some(DocKind::Form) if w.fields.is_empty() => {
            errors.push(issue("word.fields", "A form has at least one field."));
        }
        Some(DocKind::Document) if !w.fields.is_empty() => {
            errors.push(issue("word.fields", "A document has no form fields; choose a form."));
        }
        _ => {}
    }
    let mut fields = Vec::new();
    for (i, f) in w.fields.iter().enumerate() {
        let at = |k: &str| format!("word.fields.{i}.{k}");
        if !stable_id(&f.id) {
            errors.push(issue(&at("id"), "Expected a stable id: a lower-case letter, then up to 31 lower-case letters, digits or underscores."));
        } else if !ids.insert(f.id.clone()) {
            errors.push(issue(&at("id"), "Each section and field id appears once."));
        }
        if !text_ok(&f.label, 200) {
            errors.push(issue(&at("label"), "Expected 1 to 200 characters without control characters or surrounding spaces."));
        }
        if !w.sections.iter().any(|s| s.id == f.section_id) {
            errors.push(issue(&at("sectionId"), "Name one of the requested sections."));
        }
        let Some(ty) = FieldType::parse(&f.kind) else {
            errors.push(issue(&at("type"), "Expected text, multiline, date, checkbox or dropdown."));
            continue;
        };
        let options = f.options.clone().unwrap_or_default();
        match (ty, &f.options) {
            (FieldType::Dropdown, Some(o)) if (2..=20).contains(&o.len()) => {
                if o.iter().any(|x| !text_ok(x, 100)) {
                    errors.push(issue(&at("options"), "Each option is 1 to 100 characters."));
                }
                if o.iter().collect::<std::collections::HashSet<_>>().len() != o.len() {
                    errors.push(issue(&at("options"), "Each option appears once."));
                }
            }
            (FieldType::Dropdown, _) => errors.push(issue(&at("options"), "A dropdown has 2 to 20 options.")),
            (_, Some(_)) => errors.push(issue(&at("options"), "Only a dropdown has options.")),
            (_, None) => {}
        }
        match (ty, f.max_length) {
            (FieldType::Text | FieldType::Multiline, Some(n)) if !(1..=2000).contains(&n) => {
                errors.push(issue(&at("maxLength"), "Expected 1 to 2000."));
            }
            (FieldType::Text | FieldType::Multiline, _) | (_, None) => {}
            (_, Some(_)) => errors.push(issue(&at("maxLength"), "Only text fields have a maximum length.")),
        }
        if let Some(d) = &f.default {
            let ok = cell_ok(d, 500)
                && match ty {
                    FieldType::Checkbox => matches!(d.as_str(), "true" | "false"),
                    FieldType::Date => iso_date(d),
                    FieldType::Dropdown => options.contains(d),
                    FieldType::Text => !d.contains('\n') && f.max_length.is_none_or(|n| d.chars().count() <= n as usize),
                    FieldType::Multiline => f.max_length.is_none_or(|n| d.chars().count() <= n as usize),
                };
            if !ok {
                errors.push(issue(&at("default"), "The default does not meet the field's type and constraints."));
            }
        }
        fields.push(Field {
            id: f.id.clone(),
            label: f.label.clone(),
            kind: ty,
            required: f.required,
            default: f.default.clone(),
            options,
            max_length: f.max_length,
            section: f.section_id.clone(),
        });
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    Ok(Spec {
        kind: kind.unwrap_or(DocKind::Document),
        title: w.title.clone(),
        sections,
        fields,
    })
}

pub(in crate::resources::artifact_production) fn limits_of(l: Option<&LimitsIn>) -> Limits {
    let d = DEFAULT_LIMITS;
    match l {
        None => d,
        Some(l) => Limits {
            max_input_bytes: l.max_input_bytes.map_or(d.max_input_bytes, |v| v as usize),
            max_output_bytes: l.max_output_bytes.map_or(d.max_output_bytes, |v| v as usize),
            timeout_seconds: l.timeout_seconds.map_or(d.timeout_seconds, |v| v as u32),
        },
    }
}

pub(in crate::resources::artifact_production) fn limits_json(l: &Limits) -> Value {
    json!({"maxInputBytes":l.max_input_bytes,"maxOutputBytes":l.max_output_bytes,
        "timeoutSeconds":l.timeout_seconds})
}

fn unqualified(detail: &str) -> Problem {
    Problem::CodedConflict("artifact_production_route_unqualified", detail.into(), None)
}

/// Whether an input of this MIME type is a DOCX template (else it must be a text source).
pub(in crate::resources::artifact_production) fn is_template(mime: &str) -> bool {
    mime == DOCX_MIME
}

/// A resolved, reviewable production plan.
pub(in crate::resources::artifact_production) struct Plan {
    pub company: String,
    pub project: String,
    pub limits: Limits,
    pub inputs: Vec<(String, SourceRevision, usize)>,
    pub skill_version: Option<String>,
    pub preview: Value,
    pub preview_sha256: String,
}

/// Resolve every reviewed value of a request.
pub(in crate::resources::artifact_production) async fn plan(ctx: &mut TenantScope, task: &str, r: &WordRequest) -> Result<Plan, Problem> {
    let spec = spec_of(&r.word).map_err(super::super::super::input::invalid)?;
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
    if r.location != LOCATION {
        return Err(unqualified(
            "No Word producer is qualified on a private worker yet. Nothing was produced.",
        ));
    }
    let mut inputs = Vec::new();
    let mut input_dtos = Vec::new();
    let mut company = String::new();
    let mut project = String::new();
    let mut template: Option<producer::TemplateInfo> = None;
    let mut source: Option<Vec<(String, Vec<String>)>> = None;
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
                        "The task moved past version {} since this was prepared. Nothing was produced; review it again.",
                        r.criterion.task_version
                    ),
                ));
            }
            Err(("denied", _)) => {
                return Err(Problem::ForbiddenDetail("You may no longer read this input, so nothing was produced."));
            }
            Err((state, reason)) => {
                return Err(unavailable(
                    reason.unwrap_or(state),
                    "This input is not available for this criterion (missing, mismatched or outside the platform). Nothing was produced.",
                ));
            }
        };
        if let Some(run) = &rev.run {
            let pool: Option<Option<String>> =
                sqlx::query_scalar("SELECT worker_pool_id::text FROM agent_runs WHERE id=$1::text::uuid")
                    .bind(run)
                    .fetch_optional(&mut *ctx.tx)
                    .await?;
            if pool.flatten().is_some() {
                return Err(unqualified(
                    "This input was produced on a private worker pool and stays on that route; no Word producer is qualified there yet. Nothing was produced.",
                ));
            }
        }
        let bytes = read_bytes(ctx, &rev).await?.ok_or_else(|| {
            unavailable("mismatched", "The input's bytes no longer match their recorded digest. Nothing was produced.")
        })?;
        if bytes.len() > limits.max_input_bytes {
            return Err(unavailable("exceeds_limits", format!("The input is {} bytes, over the {}-byte limit.", bytes.len(), limits.max_input_bytes)));
        }
        let dto = if is_template(&rev.mime) {
            if template.is_some() {
                return Err(unavailable("join_not_supported", "Use at most one DOCX template."));
            }
            let info = producer::screen_template(&bytes).map_err(|e| unavailable(e.reason, e.detail))?;
            let d = json!({"evidenceId":inp.evidence_id,"source":rev.dto(),"bytes":bytes.len(),
                "role":"template","headings":[],"carried":info.carried});
            template = Some(info);
            d
        } else {
            if source.is_some() {
                return Err(unavailable("join_not_supported", "Use at most one text source; joining several is not qualified yet."));
            }
            let sections = producer::source_sections(&bytes, &rev.mime).map_err(|e| unavailable(e.reason, e.detail))?;
            let d = json!({"evidenceId":inp.evidence_id,"source":rev.dto(),"bytes":bytes.len(),
                "role":"source","headings":sections.iter().map(|(h, _)| h.clone()).collect::<Vec<_>>(),"carried":[]});
            source = Some(sections);
            d
        };
        input_dtos.push(dto);
        inputs.push((inp.evidence_id.clone(), rev, bytes.len()));
    }
    // Every heading a section takes paragraphs from exists in the text source.
    let mut section_dtos = Vec::new();
    for s in &spec.sections {
        let taken = match (&s.from_source, &source) {
            (None, _) => None,
            (Some(h), None) => {
                return Err(unavailable(
                    "missing_section",
                    format!("Section “{}” takes paragraphs from “{h}”, but no text source is an input.", s.heading),
                ));
            }
            (Some(h), Some(src)) => match src.iter().find(|(x, _)| x == h) {
                Some((_, p)) if p.len() <= super::SOURCE_PARAGRAPHS_MAX => Some(p.len()),
                Some(_) => {
                    return Err(unavailable("exceeds_limits", format!("“{h}” has more than {} paragraphs.", super::SOURCE_PARAGRAPHS_MAX)));
                }
                None => {
                    let have: Vec<&str> = src.iter().map(|(x, _)| x.as_str()).collect();
                    return Err(unavailable(
                        "missing_section",
                        format!("The source has no heading “{h}”. Its headings are: {}.", if have.is_empty() { "(none)".into() } else { have.join(", ") }),
                    ));
                }
            },
        };
        section_dtos.push(json!({"id":s.id,"heading":s.heading,"level":s.level,
            "paragraphs":s.paragraphs.len(),"sourceParagraphs":taken,
            "table":s.table.as_ref().map(|t| json!({"columns":t.columns.len(),"rows":t.rows.len()}))}));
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
        return Err(unqualified(&format!(
            "{agent_name} works on a private worker pool; no Word producer is qualified there yet, so nothing runs on the platform instead."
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
    let checks: Vec<Value> = validator::CHECKS
        .iter()
        .map(|(id, label)| json!({"id":id,"label":label}))
        .collect();
    let fields: Vec<Value> = spec
        .fields
        .iter()
        .map(|f| json!({"id":f.id,"label":f.label,"type":f.kind.name(),"required":f.required,"sectionId":f.section}))
        .collect();
    let preview = json!({
        "taskId":task,"taskTitle":title,"taskVersion":r.criterion.task_version,
        "criterion":{"position":r.criterion.position,"text":r.criterion.criterion},
        "format":"docx","inputs":input_dtos,
        "employee":{"id":r.agent_id,"name":agent_name},
        "skill":r.skill_key.as_ref().map(|k| json!({"key":k,"versionId":skill_version})),
        "location":LOCATION,
        "producer":{"build":PRODUCER_BUILD,"writer":WRITER},
        "validator":{"build":VALIDATOR_BUILD},
        "limits":limits_json(&limits),
        "word":serde_json::to_value(&r.word).map_err(|_| Problem::Internal)?,
        "document":{"role":spec.kind.role(),"title":spec.title,"sections":section_dtos,"fields":fields},
        "losses":producer::losses(&spec, template.as_ref()),
        "checks":checks,
    });
    let preview_sha256 = digest(serde_json::to_string(&preview).map_err(|_| Problem::Internal)?.as_bytes());
    Ok(Plan {
        company,
        project,
        limits,
        inputs,
        skill_version,
        preview,
        preview_sha256,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(word: Value) -> serde_json::Map<String, Value> {
        json!({"criterion":{"position":0,"criterion":"A form","taskVersion":2},
            "inputs":[{"evidenceId":"00000000-0000-4000-8000-000000000001"}],
            "agentId":"00000000-0000-4000-8000-000000000002","skillKey":null,
            "location":"platform_network_denied","limits":null,"word":word})
        .as_object()
        .cloned()
        .unwrap()
    }

    fn form() -> Value {
        json!({"kind":"form","title":"Intake","sections":[
            {"id":"about","heading":"About you","level":1,"paragraphs":["Tell us."],"fromSource":null,
             "table":{"columns":["Item","Cost"],"rows":[["Desk","120"]]}}],
          "fields":[{"id":"name","label":"Name","type":"text","required":true,"default":null,
             "options":null,"maxLength":80,"sectionId":"about"},
            {"id":"plan","label":"Plan","type":"dropdown","required":false,"default":"Pro",
             "options":["Basic","Pro"],"maxLength":null,"sectionId":"about"}]})
    }

    #[test]
    fn parses_a_form_and_refuses_duplicates_and_bad_constraints() {
        let r = parse_body(&body(form()), false).ok().unwrap();
        let s = spec_of(&r.word).ok().unwrap();
        assert_eq!(s.kind, DocKind::Form);
        assert_eq!(s.fields.len(), 2);
        let mut dup = form();
        dup["fields"][1]["id"] = json!("name");
        assert!(parse_body(&body(dup), false).is_err());
        let mut clash = form();
        clash["fields"][1]["id"] = json!("about");
        assert!(parse_body(&body(clash), false).is_err());
        let mut bad = form();
        bad["fields"][1]["default"] = json!("Gold");
        assert!(parse_body(&body(bad), false).is_err());
        let mut doc = form();
        doc["kind"] = json!("document");
        assert!(parse_body(&body(doc), false).is_err());
        let mut ragged = form();
        ragged["sections"][0]["table"]["rows"] = json!([["Desk"]]);
        assert!(parse_body(&body(ragged), false).is_err());
        let mut extra = body(form());
        extra.insert("spreadsheet".into(), json!({}));
        assert!(parse_body(&extra, false).is_err());
        assert!(parse_body(&body(form()), true).is_err());
    }
}
