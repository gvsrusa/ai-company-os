//! The production request (ADR-0238): parsed strictly, then resolved into a preview.
//!
//! Every value the person reviews before "Produce" is resolved here in the caller's transaction:
//! the task and criterion (through 22a/22b's criterion selection, reauthorized), each pinned input
//! revision (re-read and re-hashed), the employee and optional skill version, the execution
//! location and the limits. The preview is digested; confirming sends the digest back and the
//! same resolution runs again in the confirming transaction.
use super::super::artifact_derivatives::source::{SourceRevision, authorize, digest, read_bytes};
use super::super::tasks::criterion_evidence::Selection;
use super::spreadsheet::{
    self, ChartKind, Column, Kind, Limits, PRODUCER_BUILD, SUMMARY, Spec, VALIDATOR_BUILD,
    WRITER, producer, validator,
};
use super::*;

pub(super) const LOCATION: &str = "platform_network_denied";
pub(super) const DEFAULT_LIMITS: Limits = Limits {
    max_input_bytes: 5_242_880,
    max_rows: 10_000,
    max_output_bytes: 5_242_880,
    timeout_seconds: 60,
};

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct CriterionRef {
    pub position: u32,
    pub criterion: String,
    pub task_version: i64,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct InputRef {
    pub evidence_id: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct LimitsIn {
    pub max_input_bytes: Option<u64>,
    pub max_rows: Option<u64>,
    pub max_output_bytes: Option<u64>,
    pub timeout_seconds: Option<u64>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct ColumnIn {
    pub header: String,
    #[serde(rename = "type")]
    pub kind: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct ChartIn {
    pub kind: String,
    pub title: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct SpreadsheetIn {
    pub sheet_name: String,
    pub columns: Vec<ColumnIn>,
    pub dedupe: bool,
    pub group_by: String,
    pub measure: String,
    pub decimals: u32,
    pub chart: Option<ChartIn>,
    pub csv: bool,
    pub expected_rows: Option<u64>,
    pub expected_total: Option<String>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct ProductionRequest {
    pub criterion: CriterionRef,
    pub inputs: Vec<InputRef>,
    pub agent_id: String,
    pub skill_key: Option<String>,
    pub location: String,
    pub limits: Option<LimitsIn>,
    pub spreadsheet: SpreadsheetIn,
    /// Confirm only: the digest of the preview the person reviewed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_sha256: Option<String>,
}

fn issue(path: &str, message: &str) -> Value {
    crate::tenants::issue(path, message)
}

/// Parse and structurally validate the body; `confirm` requires `previewSha256`.
pub(super) fn parse_body(obj: &serde_json::Map<String, Value>, confirm: bool) -> Result<ProductionRequest, Problem> {
    let r: ProductionRequest = serde_json::from_value(Value::Object(obj.clone())).map_err(|e| {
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
        let bound = |v: Option<u64>, lo: u64, hi: u64, path: &str, errors: &mut Vec<Value>| {
            if let Some(v) = v {
                if v < lo || v > hi {
                    errors.push(issue(path, &format!("Expected {lo} to {hi}.")));
                }
            }
        };
        bound(l.max_input_bytes, 1, 5_242_880, "limits.maxInputBytes", &mut errors);
        bound(l.max_rows, 1, 10_000, "limits.maxRows", &mut errors);
        bound(l.max_output_bytes, 1024, 5_242_880, "limits.maxOutputBytes", &mut errors);
        bound(l.timeout_seconds, 1, 60, "limits.timeoutSeconds", &mut errors);
    }
    if let Err(mut e) = spec_of(&r.spreadsheet) {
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

/// The validated spreadsheet request as the producer's and validator's `Spec`.
pub(super) fn spec_of(s: &SpreadsheetIn) -> Result<Spec, Vec<Value>> {
    let mut errors = Vec::new();
    let sheet_ok = (1..=31).contains(&s.sheet_name.len())
        && s.sheet_name.as_bytes()[0].is_ascii_alphabetic()
        && s.sheet_name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && !s.sheet_name.eq_ignore_ascii_case(SUMMARY);
    if !sheet_ok {
        errors.push(issue(
            "spreadsheet.sheetName",
            "Expected 1 to 31 letters, digits or underscores, starting with a letter, and not “Summary”.",
        ));
    }
    if s.columns.is_empty() || s.columns.len() > 30 {
        errors.push(issue("spreadsheet.columns", "Expected 1 to 30 columns."));
    }
    let mut columns = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (i, c) in s.columns.iter().enumerate() {
        let n = c.header.chars().count();
        if n == 0 || n > 100 || c.header.trim() != c.header {
            errors.push(issue(&format!("spreadsheet.columns.{i}.header"), "Expected 1 to 100 characters without surrounding spaces."));
        }
        if !seen.insert(c.header.clone()) {
            errors.push(issue(&format!("spreadsheet.columns.{i}.header"), "Each column appears once."));
        }
        match Kind::parse(&c.kind) {
            Some(kind) => columns.push(Column { header: c.header.clone(), kind }),
            None => errors.push(issue(&format!("spreadsheet.columns.{i}.type"), "Expected text, number, integer or date.")),
        }
    }
    let kind_of = |h: &str| columns.iter().find(|c| c.header == h).map(|c| c.kind);
    if kind_of(&s.group_by) != Some(Kind::Text) {
        errors.push(issue("spreadsheet.groupBy", "Name one of the requested text columns."));
    }
    if !matches!(kind_of(&s.measure), Some(Kind::Number | Kind::Integer)) {
        errors.push(issue("spreadsheet.measure", "Name one of the requested number or integer columns."));
    }
    if s.decimals > 4 {
        errors.push(issue("spreadsheet.decimals", "Expected 0 to 4."));
    }
    let chart = match &s.chart {
        None => None,
        Some(c) => {
            let n = c.title.chars().count();
            if n == 0 || n > 100 {
                errors.push(issue("spreadsheet.chart.title", "Expected 1 to 100 characters."));
            }
            match ChartKind::parse(&c.kind) {
                Some(k) => Some((k, c.title.clone())),
                None => {
                    errors.push(issue("spreadsheet.chart.kind", "Expected column, bar or pie."));
                    None
                }
            }
        }
    };
    if let Some(t) = &s.expected_total {
        if producer::scaled(t, false).is_none() || t.contains(',') {
            errors.push(issue("spreadsheet.expectedTotal", "Expected a decimal such as 1234.50."));
        }
    }
    if s.expected_rows.is_some_and(|r| r > 10_000) {
        errors.push(issue("spreadsheet.expectedRows", "Expected at most 10000."));
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    Ok(Spec {
        sheet: s.sheet_name.clone(),
        columns,
        dedupe: s.dedupe,
        group_by: s.group_by.clone(),
        measure: s.measure.clone(),
        decimals: s.decimals,
        chart,
        csv: s.csv,
        expected_rows: s.expected_rows,
        expected_total: s.expected_total.clone(),
    })
}

pub(super) fn limits_of(l: Option<&LimitsIn>) -> Limits {
    let d = DEFAULT_LIMITS;
    match l {
        None => d,
        Some(l) => Limits {
            max_input_bytes: l.max_input_bytes.map_or(d.max_input_bytes, |v| v as usize),
            max_rows: l.max_rows.map_or(d.max_rows, |v| v as usize),
            max_output_bytes: l.max_output_bytes.map_or(d.max_output_bytes, |v| v as usize),
            timeout_seconds: l.timeout_seconds.map_or(d.timeout_seconds, |v| v as u32),
        },
    }
}

pub(super) fn limits_json(l: &Limits) -> Value {
    json!({"maxInputBytes":l.max_input_bytes,"maxRows":l.max_rows,
        "maxOutputBytes":l.max_output_bytes,"timeoutSeconds":l.timeout_seconds})
}

pub(super) fn unavailable(reason: &str, detail: impl Into<String>) -> Problem {
    Problem::CodedConflict(
        "artifact_production_unavailable",
        detail.into(),
        Some(json!([{"path":"(reason)","message":reason}])),
    )
}

fn unqualified(detail: &str) -> Problem {
    Problem::CodedConflict("artifact_production_route_unqualified", detail.into(), None)
}

/// A resolved, reviewable production plan.
pub(super) struct Plan {
    pub company: String,
    pub project: String,

    pub limits: Limits,
    pub inputs: Vec<(String, SourceRevision, usize)>,
    pub skill_version: Option<String>,
    pub preview: Value,
    pub preview_sha256: String,
}

/// Resolve every reviewed value of a request (see the module docs).
pub(super) async fn plan(ctx: &mut TenantScope, task: &str, r: &ProductionRequest) -> Result<Plan, Problem> {
    let spec = spec_of(&r.spreadsheet).map_err(super::super::input::invalid)?;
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
            "No producer is qualified on a private worker for this format yet. Nothing was produced.",
        ));
    }
    if r.inputs.len() > 1 {
        return Err(unavailable(
            "join_not_supported",
            "This lane produces a workbook from one dataset; joining several inputs is not qualified yet.",
        ));
    }
    let mut inputs = Vec::new();
    let mut input_dtos = Vec::new();
    let mut company = String::new();
    let mut project = String::new();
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
            let pool: Option<Option<String>> = sqlx::query_scalar(
                "SELECT worker_pool_id::text FROM agent_runs WHERE id=$1::text::uuid",
            )
            .bind(run)
            .fetch_optional(&mut *ctx.tx)
            .await?;
            if pool.flatten().is_some() {
                return Err(unqualified(
                    "This input was produced on a private worker pool and stays on that route; no producer is qualified there yet. Nothing was produced.",
                ));
            }
        }
        let bytes = read_bytes(ctx, &rev)
            .await?
            .ok_or_else(|| unavailable("mismatched", "The input's bytes no longer match their recorded digest. Nothing was produced."))?;
        if bytes.len() > limits.max_input_bytes {
            return Err(unavailable("exceeds_limits", format!("The input is {} bytes, over the {}-byte limit.", bytes.len(), limits.max_input_bytes)));
        }
        let text = producer::screen(&bytes).map_err(|e| unavailable(e.reason, e.detail))?;
        let records = producer::records(text, limits.max_rows).map_err(|e| unavailable(e.reason, e.detail))?;
        let header: Vec<String> = records.first().map(|h| h.iter().map(|c| c.trim().to_owned()).collect()).unwrap_or_default();
        for c in &spec.columns {
            if !header.contains(&c.header) {
                return Err(unavailable("missing_column", format!("The input has no column “{}”. Its columns are: {}.", c.header, header.join(", "))));
            }
        }
        input_dtos.push(json!({"evidenceId":inp.evidence_id,"source":rev.dto(),"bytes":bytes.len(),
            "columns":header,"rows":records.len().saturating_sub(1)}));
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
        return Err(unqualified(&format!(
            "{agent_name} works on a private worker pool; no producer is qualified there yet, so nothing runs on the platform instead."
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
    let mut sheets = vec![json!({"name":spec.sheet,"role":"data",
        "columns":spec.columns.iter().map(|c| json!({"header":c.header,"type":c.kind.name()})).collect::<Vec<_>>()})];
    sheets.push(json!({"name":SUMMARY,"role":"summary","groupBy":spec.group_by,"measure":spec.measure,
        "formulas":["ROUND(SUMPRODUCT(...))","SUMPRODUCT(...)","ROUND(SUM(...))","SUM(...)"]}));
    let preview = json!({
        "taskId":task,"taskTitle":title,"taskVersion":r.criterion.task_version,
        "criterion":{"position":r.criterion.position,"text":r.criterion.criterion},
        "format":"xlsx","inputs":input_dtos,
        "employee":{"id":r.agent_id,"name":agent_name},
        "skill":r.skill_key.as_ref().map(|k| json!({"key":k,"versionId":skill_version})),
        "location":LOCATION,
        "producer":{"build":PRODUCER_BUILD,"writer":WRITER},
        "validator":{"build":VALIDATOR_BUILD},
        "limits":limits_json(&limits),
        "spreadsheet":serde_json::to_value(&r.spreadsheet).map_err(|_| Problem::Internal)?,
        "workbook":{"sheets":sheets,"chart":spec.chart.as_ref().map(|(k,t)| json!({"kind":k.name(),"title":t}))},
        "csv":if spec.csv { json!({"loss":spreadsheet::csv_loss(&spec)}) } else { Value::Null },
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
