//! The Word lane on the shared production routes (ADR-0238 addendum). The 23a handlers hand a
//! request here when its body carries the `word` extension (preview, confirm), a Word receipt
//! (`operation`), a Word output role (`document`, `form`), or when the job's format is `docx`.
use super::super::super::artifact_derivatives::source::digest;
use super::super::{HEADERS, idempotency_key};
use super::request::{self, WordIn, parse_body, plan, spec_of};
use super::{DOCX_MIME, DocKind, PRODUCER_BUILD, Spec, VALIDATOR_BUILD, WRITER, admits};
use crate::resources::*;
use std::collections::BTreeMap;

/// Whether a preview or confirm body is a Word request.
pub(in crate::resources) fn claims(obj: &Result<serde_json::Map<String, Value>, Problem>) -> bool {
    obj.as_ref().is_ok_and(|o| o.contains_key("word"))
}

/// Whether a reader-receipt body is a Word receipt.
pub(in crate::resources) fn claims_receipt(obj: &Result<serde_json::Map<String, Value>, Problem>) -> bool {
    // Word receipts name a Word operation; image receipts (23b) name their own.
    obj.as_ref()
        .is_ok_and(|o| matches!(o.get("operation").and_then(Value::as_str), Some("edit_reopen" | "fill_form")))
}

macro_rules! ts {
    ($c:literal) => {
        concat!("to_char(", $c, " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")
    };
}

fn parse_json(s: &str) -> Value {
    serde_json::from_str(s).unwrap_or(Value::Null)
}

/// A Word job as the API presents it (`WordProduction`), read in the caller's transaction.
pub(in crate::resources) async fn job_dto(ctx: &mut TenantScope, task: &str, job: &str) -> Result<Value, Problem> {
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
          WHERE j.tenant_id=$1::text::uuid AND j.id=$2::text::uuid AND j.task_id=$3::text::uuid AND j.format='docx'"
    ))
    .bind(&ctx.tenant)
    .bind(job)
    .bind(task)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let state: String = row.try_get(15)?;
    let lost: bool = row.try_get(17)?;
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
    let mut inventory = Value::Null;
    let mut delivered: Option<String> = None;
    let outputs = sqlx::query(concat!(
        "SELECT id::text,role,ordinal,sha256,size_bytes,mime,producer_build,losses::text,summary::text,attempt,",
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
        let role: String = r.try_get(1)?;
        if matches!(role.as_str(), "document" | "form") {
            inventory = parse_json(r.try_get::<&str, _>(8)?);
            delivered = Some(r.try_get(3)?);
        }
        Ok(json!({"id":r.try_get::<String,_>(0)?,"role":role,"ordinal":r.try_get::<i32,_>(2)?,
            "sha256":r.try_get::<String,_>(3)?,"bytes":r.try_get::<i32,_>(4)?,
            "mime":r.try_get::<String,_>(5)?,"producerBuild":r.try_get::<String,_>(6)?,
            "losses":parse_json(r.try_get::<&str,_>(7)?),"attempt":r.try_get::<i32,_>(9)?,
            "createdAt":r.try_get::<String,_>(10)?}))
    })
    .collect::<Result<Vec<_>, sqlx::Error>>()?;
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
        "SELECT r.id::text,r.reader,r.reader_version,r.output_sha256,r.outcome,r.mismatches::text,r.operation,
                r.observation::text,r.losses::text,r.recorded_by::text,",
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
        Ok(json!({"id":r.try_get::<String,_>(0)?,"reader":r.try_get::<String,_>(1)?,
            "readerVersion":r.try_get::<String,_>(2)?,"outputSha256":r.try_get::<String,_>(3)?,
            "outcome":r.try_get::<String,_>(4)?,"mismatches":parse_json(r.try_get::<&str,_>(5)?),
            "operation":r.try_get::<String,_>(6)?,"observation":parse_json(r.try_get::<&str,_>(7)?),
            "losses":parse_json(r.try_get::<&str,_>(8)?),
            "recordedBy":r.try_get::<String,_>(9)?,"recordedAt":r.try_get::<String,_>(10)?}))
    })
    .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let accepted = receipts.iter().any(|r| {
        r["outcome"] == "passed" && Some(r["outputSha256"].as_str().unwrap_or("")) == delivered.as_deref()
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
    let skill: Option<String> = row.try_get(7)?;
    Ok(json!({
        "id":row.try_get::<String,_>(0)?,"taskId":row.try_get::<String,_>(1)?,
        "taskVersion":row.try_get::<i32,_>(2)?,
        "criterion":{"position":row.try_get::<i32,_>(3)?,"text":row.try_get::<String,_>(4)?},
        "format":"docx",
        "employee":{"id":row.try_get::<String,_>(5)?,"name":row.try_get::<String,_>(6)?},
        "skill":skill.map(|k| Ok::<_, sqlx::Error>(json!({"key":k,"versionId":row.try_get::<Option<String>,_>(8)?}))).transpose()?,
        "location":row.try_get::<String,_>(9)?,
        "producer":{"build":row.try_get::<String,_>(10)?,"writer":WRITER},
        "validator":{"build":row.try_get::<String,_>(11)?},
        "limits":parse_json(row.try_get::<&str,_>(12)?),
        "word":parse_json(row.try_get::<&str,_>(13)?),
        "previewSha256":row.try_get::<String,_>(14)?,
        "state":shown,"attempt":row.try_get::<i32,_>(16)?,
        "failure":row.try_get::<Option<String>,_>(18)?.map(|reason| Ok::<_, sqlx::Error>(json!({"reason":reason,"detail":row.try_get::<Option<String>,_>(19)?}))).transpose()?,
        "inputs":inputs,"attempts":attempts,"outputs":outputs,"inventory":inventory,
        "validation":validation,"readerReceipts":receipts,
        "independentlyAccepted":accepted,"evidenceId":evidence,
        "createdAt":row.try_get::<String,_>(20)?,"completedAt":row.try_get::<Option<String>,_>(21)?,
    }))
}

pub(in crate::resources) async fn preview(
    app: App,
    id: &RequestId,
    key: String,
    headers: HeaderMap,
    obj: Result<serde_json::Map<String, Value>, Problem>,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "task.write").await?;
        let task = uuid_param("taskId", &key)?;
        let r = parse_body(&obj?, false)?;
        let p = plan(&mut ctx, &task, &r).await?;
        ctx.tx.commit().await?;
        let mut dto = p.preview;
        dto["previewSha256"] = json!(p.preview_sha256);
        Ok::<_, Problem>((HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(id))
}

/// Confirm a reviewed preview: record the job and its pinned inputs, then run its first attempt.
pub(in crate::resources) async fn confirm(
    app: App,
    id: &RequestId,
    key: String,
    headers: HeaderMap,
    obj: Result<serde_json::Map<String, Value>, Problem>,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "task.write").await?;
        let task = uuid_param("taskId", &key)?;
        let idem = idempotency_key(&headers)?;
        let r = parse_body(&obj?, true)?;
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
                "What would be produced changed since you reviewed it (inputs, template, employee, limits or checks). Nothing was produced; review the preview again.".into(),
            ));
        }
        let spec_json = serde_json::to_value(&r.word).map_err(|_| Problem::Internal)?;
        let job: String = sqlx::query_scalar(
            "INSERT INTO artifact_production_jobs
                    (tenant_id,company_id,project_id,task_id,task_version,criterion_position,criterion,format,
                     agent_id,skill_key,skill_version_id,location,producer_build,validator_build,limits,spec,
                     preview_sha256,requested_by,idempotency_key,request_sha256)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,'docx',$8::text::uuid,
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
        .bind(super::super::request::LOCATION)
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
        super::run::attempt(&app, &headers, &task, &job).await?;
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let dto = job_dto(&mut ctx, &task, &job).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>((axum::http::StatusCode::CREATED, HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(id))
}

/// The delivered DOCX, through the task: the job, the output digest and every input's read rule are
/// checked again; the raw artifact route never serves production kinds.
pub(in crate::resources) async fn download(
    app: App,
    id: &RequestId,
    key: String,
    job: String,
    role: String,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let task = uuid_param("taskId", &key)?;
        let job = uuid_param("jobId", &job)?;
        let row: Option<(String, Vec<u8>)> = sqlx::query_as(
            "SELECT o.sha256,a.bytes FROM artifact_production_outputs o
               JOIN artifact_production_jobs j ON j.tenant_id=o.tenant_id AND j.id=o.job_id
               JOIN artifacts a ON a.tenant_id=o.tenant_id AND a.id=o.artifact_id
              WHERE o.tenant_id=$1::text::uuid AND o.job_id=$2::text::uuid AND j.task_id=$3::text::uuid
                AND j.format='docx' AND o.role=$4 AND o.ordinal=0 AND o.mime=$5",
        )
        .bind(&ctx.tenant)
        .bind(&job)
        .bind(&task)
        .bind(&role)
        .bind(DOCX_MIME)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let (sha, bytes) = row.ok_or(Problem::Missing)?;
        if digest(&bytes) != sha {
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
                return Err(Problem::ForbiddenDetail("You may no longer read this document's inputs."));
            }
        }
        ctx.tx.commit().await?;
        let name = format!("{role}-{}.docx", &job[..8]);
        Ok::<_, Problem>(
            (
                HEADERS,
                [
                    (header::CONTENT_TYPE, DOCX_MIME.to_owned()),
                    (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\"")),
                    (header::ETAG, format!("\"{sha}\"")),
                ],
                bytes,
            )
                .into_response(),
        )
    }
    .await;
    result.unwrap_or_else(|e| e.response(id))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReaderIn {
    name: String,
    version: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct OpenedIn {
    headings: Vec<String>,
    field_ids: Vec<String>,
    tables: u32,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ParagraphEdit {
    section_id: String,
    index: u32,
    text: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CellEdit {
    section_id: String,
    row: u32,
    column: u32,
    text: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct EditIn {
    paragraph: ParagraphEdit,
    table_cell: Option<CellEdit>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AfterIn {
    headings: Vec<String>,
    field_ids: Vec<String>,
    tables: u32,
    paragraph: String,
    table_cell: Option<String>,
    fields: BTreeMap<String, String>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ObservationIn {
    opened: OpenedIn,
    edit: EditIn,
    fill: BTreeMap<String, String>,
    after_reopen: AfterIn,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReceiptIn {
    output_sha256: String,
    reader: ReaderIn,
    operation: String,
    observation: ObservationIn,
    losses: Vec<String>,
}

fn short(s: &str, max: usize) -> bool {
    s.chars().count() <= max
}

/// Compare an independent reader's observation of the delivered document with the request and
/// the validator's expectations. Returns mismatches, or a 422 when the edit addresses nothing.
fn compare(spec: &Spec, expected: &Value, o: &ObservationIn) -> Result<Vec<String>, Problem> {
    let mut m = Vec::new();
    let headings: Vec<String> = expected["headings"]
        .as_array()
        .map(|a| a.iter().filter_map(|h| h.as_str().map(str::to_owned)).collect())
        .unwrap_or_default();
    let ids: Vec<String> = spec.fields.iter().map(|f| f.id.clone()).collect();
    let mut sorted_ids = ids.clone();
    sorted_ids.sort();
    let sorted = |v: &[String]| {
        let mut v = v.to_vec();
        v.sort();
        v
    };
    let paragraphs_of = |sid: &str| {
        expected["sections"]
            .as_array()
            .and_then(|a| a.iter().find(|s| s["id"] == sid))
            .map(|s| (s["paragraphs"].as_u64().unwrap_or(0), s["table"].clone()))
    };
    if headings.is_empty() {
        m.push("The validator recorded no expected headings for this document.".to_owned());
    }
    if o.opened.headings != headings {
        m.push(format!("on opening, the headings read {:?} instead of {:?}", o.opened.headings, headings));
    }
    if sorted(&o.opened.field_ids) != sorted_ids {
        m.push(format!("on opening, the form controls are {:?} instead of {:?}", o.opened.field_ids, ids));
    }
    let tables = spec.sections.iter().filter(|s| s.table.is_some()).count() as u32;
    if o.opened.tables != tables {
        m.push(format!("on opening, the document shows {} table(s) instead of {tables}", o.opened.tables));
    }
    // The edits must address a paragraph and (when there is one) a table cell of the request.
    let bad_edit = |path: &str, msg: &str| Problem::ValidationDetail(
        "The reported edit does not address the delivered document.".into(),
        json!([crate::tenants::issue(path, msg)]),
    );
    match paragraphs_of(&o.edit.paragraph.section_id) {
        Some((n, _)) if u64::from(o.edit.paragraph.index) < n => {}
        _ => return Err(bad_edit("observation.edit.paragraph", "Name a paragraph of a requested section.")),
    }
    match (&o.edit.table_cell, tables) {
        (None, 0) => {}
        (None, _) => return Err(bad_edit("observation.edit.tableCell", "Edit one table cell of the document.")),
        (Some(c), _) => {
            let t = spec.sections.iter().find(|s| s.id == c.section_id).and_then(|s| s.table.as_ref());
            let ok = t.is_some_and(|t| (c.row as usize) < t.rows.len() && (c.column as usize) < t.columns.len());
            if !ok {
                return Err(bad_edit("observation.edit.tableCell", "Name a data cell of a requested table."));
            }
        }
    }
    if o.after_reopen.paragraph != o.edit.paragraph.text {
        m.push("after saving and reopening, the edited paragraph does not hold the edit".to_owned());
    }
    if o.after_reopen.table_cell.as_deref() != o.edit.table_cell.as_ref().map(|c| c.text.as_str()) {
        m.push("after saving and reopening, the edited table cell does not hold the edit".to_owned());
    }
    if o.after_reopen.headings != headings {
        m.push("after saving and reopening, the headings changed".to_owned());
    }
    if o.after_reopen.tables != tables {
        m.push(format!("after saving and reopening, the document shows {} table(s) instead of {tables}", o.after_reopen.tables));
    }
    if sorted(&o.after_reopen.field_ids) != sorted_ids {
        m.push("after saving and reopening, the form controls are no longer the live, identified controls requested (flattened or lost)".to_owned());
    }
    match spec.kind {
        DocKind::Document => {
            if !o.fill.is_empty() || !o.after_reopen.fields.is_empty() {
                m.push("a document has no form fields to fill".to_owned());
            }
        }
        DocKind::Form => {
            for f in &spec.fields {
                let v = o.fill.get(&f.id);
                if f.required && v.is_none_or(|v| v.is_empty() || (f.kind == super::FieldType::Checkbox && v == "false")) {
                    m.push(format!("required field “{}” was not filled", f.id));
                }
                if let Some(v) = v {
                    if let Err(e) = admits(f, v) {
                        m.push(e);
                    }
                    if o.after_reopen.fields.get(&f.id) != Some(v) {
                        m.push(format!("after saving and reopening, “{}” does not hold the value filled", f.id));
                    }
                }
            }
            for k in o.fill.keys() {
                if !ids.contains(k) {
                    m.push(format!("“{k}” is not a field of this form"));
                }
            }
        }
    }
    Ok(m)
}

/// Record what an independent reader showed after opening, editing (and filling), saving and
/// reopening the delivered document; the API compares it with the request and the validation.
pub(in crate::resources) async fn receipt(
    app: App,
    id: &RequestId,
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
        if !super::super::super::input::content_digest(&b.output_sha256) {
            errors.push(crate::tenants::issue("outputSha256", "Invalid string: must match pattern"));
        }
        for (path, v) in [("reader.name", &b.reader.name), ("reader.version", &b.reader.version)] {
            if v.trim().is_empty() || v.chars().count() > 100 {
                errors.push(crate::tenants::issue(path, "Expected 1 to 100 characters."));
            }
        }
        if !matches!(b.operation.as_str(), "edit_reopen" | "fill_form") {
            errors.push(crate::tenants::issue("operation", "Expected edit_reopen or fill_form."));
        }
        let o = &b.observation;
        let lists_ok = o.opened.headings.len() <= 100
            && o.after_reopen.headings.len() <= 100
            && o.opened.field_ids.len() <= 100
            && o.after_reopen.field_ids.len() <= 100
            && o.fill.len() <= 100
            && o.after_reopen.fields.len() <= 100
            && b.losses.len() <= 20;
        let text_ok = o.opened.headings.iter().chain(&o.after_reopen.headings).chain(&o.opened.field_ids).chain(&o.after_reopen.field_ids).all(|s| short(s, 200))
            && o.fill.iter().chain(&o.after_reopen.fields).all(|(k, v)| short(k, 64) && short(v, 2000))
            && short(&o.edit.paragraph.text, 4000)
            && short(&o.after_reopen.paragraph, 4000)
            && o.edit.table_cell.as_ref().is_none_or(|c| short(&c.text, 500))
            && o.after_reopen.table_cell.as_ref().is_none_or(|c| short(c, 500))
            && short(&o.edit.paragraph.section_id, 64)
            && b.losses.iter().all(|l| !l.trim().is_empty() && short(l, 200));
        if !lists_ok || !text_ok {
            errors.push(crate::tenants::issue("observation", "Too many or too long values."));
        }
        if !errors.is_empty() {
            return Err(super::super::super::input::invalid(errors));
        }
        let found: Option<(String, String, String, String, Option<String>)> = sqlx::query_as(
            "SELECT j.company_id::text,o.id::text,o.sha256,j.spec::text,v.expected::text
               FROM artifact_production_jobs j
               JOIN artifact_production_outputs o ON o.tenant_id=j.tenant_id AND o.job_id=j.id
                AND o.role IN ('document','form') AND o.ordinal=0
               LEFT JOIN artifact_production_validations v ON v.tenant_id=j.tenant_id AND v.job_id=j.id AND v.output_id=o.id
              WHERE j.tenant_id=$1::text::uuid AND j.id=$2::text::uuid AND j.task_id=$3::text::uuid AND j.format='docx'",
        )
        .bind(&ctx.tenant)
        .bind(&job)
        .bind(&task)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let Some((company, output, sha, spec_json, expected)) = found else {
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
                "No Word document was produced by this job, so there is nothing for a reader to open.".into(),
                None,
            ));
        };
        if b.output_sha256 != sha {
            return Err(Problem::CodedConflict(
                "artifact_production_inactive",
                "The reader opened a different file than this job delivered (its digest differs). Nothing was recorded.".into(),
                Some(json!([{"path":"outputSha256","message":"Not the delivered document."}])),
            ));
        }
        let wi: WordIn = serde_json::from_str(&spec_json).map_err(|_| Problem::Internal)?;
        let spec = spec_of(&wi).map_err(|_| Problem::Internal)?;
        if b.operation != spec.kind.operation() {
            return Err(Problem::ValidationDetail(
                format!("A Word {} is checked by the {} operation.", spec.kind.role(), spec.kind.operation()),
                json!([crate::tenants::issue("operation", "Not this output's reader operation.")]),
            ));
        }
        let expected = expected.as_deref().map(|e| serde_json::from_str::<Value>(e).unwrap_or(Value::Null)).unwrap_or(Value::Null);
        let mismatches = compare(&spec, &expected, o)?;
        let outcome = if mismatches.is_empty() { "passed" } else { "failed" };
        let observation = serde_json::to_value(o).map_err(|_| Problem::Internal)?;
        let losses: Vec<&str> = b.losses.iter().map(|l| l.trim()).collect();
        sqlx::query(
            "INSERT INTO artifact_production_reader_receipts
                    (tenant_id,company_id,job_id,output_id,output_sha256,reader,reader_version,outcome,mismatches,
                     recorded_by,operation,observation,losses)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8,$9::jsonb,
                     $10::text::uuid,$11,$12::jsonb,$13::jsonb)",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&job)
        .bind(&output)
        .bind(&sha)
        .bind(b.reader.name.trim())
        .bind(b.reader.version.trim())
        .bind(outcome)
        .bind(json!(mismatches).to_string())
        .bind(&ctx.user)
        .bind(&b.operation)
        .bind(observation.to_string())
        .bind(json!(losses).to_string())
        .execute(&mut *ctx.tx)
        .await?;
        let dto = job_dto(&mut ctx, &task, &job).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>((axum::http::StatusCode::CREATED, HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(id))
}

#[cfg(test)]
mod tests {
    use super::super::producer::tests::form;
    use super::*;

    fn observation(spec: &Spec) -> ObservationIn {
        let ids: Vec<String> = spec.fields.iter().map(|f| f.id.clone()).collect();
        let heads = vec!["Summary".to_owned(), "Contact".to_owned()];
        let fill: BTreeMap<String, String> = [("name", "Ada"), ("agree", "true"), ("plan", "Basic")]
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .collect();
        ObservationIn {
            opened: OpenedIn { headings: heads.clone(), field_ids: ids.clone(), tables: 1 },
            edit: EditIn {
                paragraph: ParagraphEdit { section_id: "summary".into(), index: 0, text: "Edited.".into() },
                table_cell: Some(CellEdit { section_id: "summary".into(), row: 0, column: 1, text: "130".into() }),
            },
            fill: fill.clone(),
            after_reopen: AfterIn { headings: heads, field_ids: ids, tables: 1, paragraph: "Edited.".into(), table_cell: Some("130".into()), fields: fill },
        }
    }

    fn expected() -> Value {
        json!({"headings":["Summary","Contact"],"sections":[{"id":"summary","paragraphs":3,"table":{"columns":2,"rows":2}},{"id":"contact","paragraphs":0,"table":null}]})
    }

    #[test]
    fn a_complete_fill_passes_and_gaps_are_named() {
        let spec = form();
        assert!(compare(&spec, &expected(), &observation(&spec)).ok().unwrap().is_empty());
        let mut o = observation(&spec);
        o.fill.remove("name");
        o.after_reopen.fields.remove("name");
        o.after_reopen.field_ids.retain(|i| i != "plan");
        let m = compare(&spec, &expected(), &o).ok().unwrap();
        assert!(m.iter().any(|x| x.contains("“name” was not filled")));
        assert!(m.iter().any(|x| x.contains("flattened")));
        let mut o = observation(&spec);
        o.edit.paragraph.index = 9;
        assert!(compare(&spec, &expected(), &o).is_err());
        let mut o = observation(&spec);
        o.fill.insert("plan".into(), "Gold".into());
        o.after_reopen.fields.insert("plan".into(), "Gold".into());
        assert!(!compare(&spec, &expected(), &o).ok().unwrap().is_empty());
    }
}
