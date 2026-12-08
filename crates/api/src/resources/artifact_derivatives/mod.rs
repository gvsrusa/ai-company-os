//! Cowork 22b (ADR-0233): render and validate a derivative of the exact reviewed source.
//!
//! Every request names a criterion selection exactly as the 22a reader does (live task version or
//! receipt transition, criterion position and text, evidence ID). The selection is resolved and
//! reauthorized through [`source::authorize`] on every request — render, status, manifest and each
//! page read — and a derivative is found only by that source revision within its custody scope
//! (tenant, company, project), its renderer build and profile. The source digest is recomputed
//! before the render and by the renderer; each page's digest is recomputed before it is served.
//!
//! The inert profile ([`inert`]) validates bytes and produces inert text, table and PNG pages in
//! process, without converters, processes or network. Formats that need a converter are refused as
//! `not_qualified` until an isolated worker is qualified for them.
//!
//! Cowork 22e adds qualified viewer profiles ([`viewers`]: math, Mermaid, WaveDrom) and the HTML
//! excerpt profile ([`html_excerpt`]) under `profiles/{profile}`. Each is its own renderer build and
//! profile key, so it is deduplicated, retired and disposed exactly like the inert profile; each
//! produces bounded JSON pages of an inert model (never markup or script), computed in process.
pub(in crate::resources) mod html_excerpt;
pub(in crate::resources) mod inert;
pub(in crate::resources) mod source;
pub(in crate::resources) mod viewers;

use super::tasks::criterion_evidence::{Selection, parse};
use super::*;
use axum::routing::get;
use source::{SourceRevision, Sourced, authorize, digest, read_bytes};
use sqlx::Row as _;

/// Unpinned derivatives are disposed this long after their last use.
const RETENTION_DAYS: i32 = 30;

pub fn router() -> axum::Router<App> {
    axum::Router::new()
        .route(
            "/v1/tasks/{task_id}/artifact-derivatives",
            get(status).post(render),
        )
        .route(
            "/v1/tasks/{task_id}/artifact-derivatives/pages/{page}",
            get(page),
        )
        .route(
            "/v1/tasks/{task_id}/artifact-derivatives/pages/{page}/image",
            get(image),
        )
        .route(
            "/v1/tasks/{task_id}/artifact-derivatives/profiles/{profile}",
            get(viewers::status).post(viewers::render),
        )
        .route(
            "/v1/tasks/{task_id}/artifact-derivatives/profiles/{profile}/pages/{page}",
            get(viewers::page),
        )
        .merge(html_excerpt::router())
}

/// One renderer: its build and profile keys (with the source revision, the dedup and retirement
/// identity of a derivative) and the in-process function that derives pages from source bytes.
pub(super) struct Profile {
    pub(super) build: &'static str,
    pub(super) profile: &'static str,
    pub(super) derive: fn(&str, Option<&str>, &[u8]) -> inert::Derivation,
}

const INERT: Profile = Profile {
    build: inert::BUILD,
    profile: inert::PROFILE,
    derive: inert::derive,
};

const HEADERS: [(header::HeaderName, &str); 2] = [
    (header::CACHE_CONTROL, "no-store"),
    (
        header::CONTENT_SECURITY_POLICY,
        "default-src 'none'; sandbox",
    ),
];

/// One live (undisposed) derivative row, as read for the manifest.
struct Row {
    id: String,
    company: String,
    job_state: String,
    lease_lost: bool,
    outcome: Option<String>,
    reason: Option<String>,
    format: Option<String>,
    truncated: bool,
    fidelity: Vec<String>,
    output: Option<String>,
    pinned: bool,
    expired: bool,
    created: String,
    completed: Option<String>,
}

async fn current(
    ctx: &mut TenantScope,
    s: &Sourced,
    rev: &SourceRevision,
    p: &Profile,
) -> Result<Option<Row>, Problem> {
    let row = sqlx::query(
        "SELECT id::text,company_id::text,job_state,
                coalesce(job_state='leased' AND lease_expires_at<now(),false),
                outcome,reason,format,truncated,fidelity_loss,output_sha256,pinned,
                NOT pinned AND last_used_at < now()-make_interval(days=>$10),
                to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
                to_char(completed_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
           FROM artifact_derivatives
          WHERE tenant_id=$1::text::uuid AND company_id=$2::text::uuid AND project_id=$3::text::uuid
            AND source_kind=$4 AND artifact_id=$5::text::uuid AND coalesce(event_seq,-1)=$6
            AND source_sha256=$7 AND renderer_build=$8 AND profile=$9 AND disposed_at IS NULL",
    )
    .bind(&ctx.tenant)
    .bind(&s.company)
    .bind(&s.project)
    .bind(rev.kind)
    .bind(&rev.artifact)
    .bind(rev.seq.unwrap_or(-1))
    .bind(&rev.sha256)
    .bind(p.build)
    .bind(p.profile)
    .bind(RETENTION_DAYS)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some(r) = row else { return Ok(None) };
    Ok(Some(Row {
        id: r.try_get(0)?,
        company: r.try_get(1)?,
        job_state: r.try_get(2)?,
        lease_lost: r.try_get(3)?,
        outcome: r.try_get(4)?,
        reason: r.try_get(5)?,
        format: r.try_get(6)?,
        truncated: r.try_get(7)?,
        fidelity: r.try_get(8)?,
        output: r.try_get(9)?,
        pinned: r.try_get(10)?,
        expired: r.try_get(11)?,
        created: r.try_get(12)?,
        completed: r.try_get(13)?,
    }))
}

/// Delete a derivative's pages and record what was disposed and why.
async fn dispose(ctx: &mut TenantScope, row: &Row, reason: &str) -> Result<(), Problem> {
    sqlx::query(
        "WITH gone AS (DELETE FROM artifact_derivative_pages
                        WHERE tenant_id=$1::text::uuid AND derivative_id=$2::text::uuid
                        RETURNING size_bytes)
         INSERT INTO artifact_derivative_disposals
                (tenant_id,company_id,derivative_id,reason,pages_disposed,bytes_disposed)
         SELECT $1::text::uuid,$3::text::uuid,$2::text::uuid,$4,count(*),coalesce(sum(size_bytes),0)
           FROM gone",
    )
    .bind(&ctx.tenant)
    .bind(&row.id)
    .bind(&row.company)
    .bind(reason)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE artifact_derivatives SET disposed_at=now()
          WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid",
    )
    .bind(&ctx.tenant)
    .bind(&row.id)
    .execute(&mut *ctx.tx)
    .await?;
    Ok(())
}

/// Render the source with the inert profile and store the result (deduplicated).
async fn store(
    ctx: &mut TenantScope,
    s: &Sourced,
    rev: &SourceRevision,
    p: &Profile,
) -> Result<bool, Problem> {
    // The renderer recomputes the digest of the bytes it reads.
    let Some(bytes) = read_bytes(ctx, rev).await? else {
        return Ok(false);
    };
    let (outcome, reason, format, pages, truncated, fidelity) =
        match (p.derive)(&rev.mime, rev.path.as_deref(), &bytes) {
            inert::Derivation::Available {
                format,
                pages,
                truncated,
                fidelity,
            } => ("available", None, Some(format), pages, truncated, fidelity),
            inert::Derivation::Refused {
                outcome,
                reason,
                format,
            } => (outcome, Some(reason), format, vec![], false, vec![]),
        };
    let digests: Vec<String> = pages.iter().map(|p| digest(&p.bytes)).collect();
    let manifest = (!pages.is_empty()).then(|| {
        let lines: String = pages
            .iter()
            .zip(&digests)
            .enumerate()
            .map(|(i, (p, d))| format!("{i}:{}:{d}\n", p.kind))
            .collect();
        digest(lines.as_bytes())
    });
    let id: Option<String> = sqlx::query_scalar(
        "INSERT INTO artifact_derivatives
                (tenant_id,company_id,project_id,source_kind,artifact_id,run_id,event_seq,path,
                 source_sha256,source_mime,renderer_build,profile,job_state,outcome,reason,format,
                 page_count,truncated,fidelity_loss,output_sha256,pinned,requested_by,completed_at)
         VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::uuid,$6::text::uuid,$7,$8,
                 $9,$10,$11,$12,'completed',$13,$14,$15,$16,$17,$18,$19,$20,$21::text::uuid,now())
         ON CONFLICT (tenant_id,company_id,project_id,source_kind,artifact_id,(coalesce(event_seq,-1)),
                      source_sha256,renderer_build,profile) WHERE disposed_at IS NULL DO NOTHING
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&s.company)
    .bind(&s.project)
    .bind(rev.kind)
    .bind(&rev.artifact)
    .bind(&rev.run)
    .bind(rev.seq)
    .bind(&rev.path)
    .bind(&rev.sha256)
    .bind(&rev.mime)
    .bind(p.build)
    .bind(p.profile)
    .bind(outcome)
    .bind(reason)
    .bind(format)
    .bind(pages.len() as i32)
    .bind(truncated)
    .bind(&fidelity)
    .bind(&manifest)
    .bind(s.recorded)
    .bind(&ctx.user)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    // A concurrent request stored the same derivative first: use it.
    let Some(id) = id else { return Ok(true) };
    for (i, (p, d)) in pages.iter().zip(&digests).enumerate() {
        sqlx::query(
            "INSERT INTO artifact_derivative_pages
                    (tenant_id,company_id,derivative_id,page,kind,mime,sha256,size_bytes,bytes,
                     width,height,truncated)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
        )
        .bind(&ctx.tenant)
        .bind(&s.company)
        .bind(&id)
        .bind(i as i32)
        .bind(p.kind)
        .bind(p.mime)
        .bind(d)
        .bind(p.bytes.len() as i32)
        .bind(&p.bytes)
        .bind(p.width.map(|w| w as i32))
        .bind(p.height.map(|h| h as i32))
        .bind(p.truncated)
        .execute(&mut *ctx.tx)
        .await?;
    }
    Ok(true)
}

/// Resolve the selection, apply retention and retirement, optionally render, and describe it.
async fn locate(
    ctx: &mut TenantScope,
    task: &str,
    sel: &Selection,
    render: bool,
    p: &Profile,
) -> Result<Value, Problem> {
    let s = authorize(ctx, task, sel).await?;
    let mut dto = json!({"state":"not_requested","reason":null,"context":s.context,"source":null,
        "derivativeId":null,"renderer":null,"format":null,"jobState":null,"outputSha256":null,
        "pages":[],"truncated":false,"fidelityLoss":[],"pinned":false,"createdAt":null,
        "completedAt":null,"expiresAt":null,"availableFormats":inert::AVAILABLE});
    let rev = match &s.source {
        Err((state, reason)) => {
            dto["state"] = json!(state);
            dto["reason"] = json!(reason);
            return Ok(dto);
        }
        Ok(rev) => rev.clone(),
    };
    dto["source"] = rev.dto();
    let retired: Option<String> = sqlx::query_scalar(
        "SELECT reason FROM artifact_renderer_retirements WHERE renderer_build=$1",
    )
    .bind(p.build)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let mut row = current(ctx, &s, &rev, p).await?;
    let mut expired = false;
    if let Some(r) = row.take() {
        if retired.is_some() {
            dispose(ctx, &r, "renderer_retired").await?;
        } else if r.expired {
            dispose(ctx, &r, "expired").await?;
            expired = true;
        } else if (r.job_state == "failed" || r.lease_lost) && render {
            dispose(ctx, &r, "superseded").await?;
        } else {
            row = Some(r);
        }
    }
    if retired.is_some() {
        dto["state"] = json!("unavailable");
        dto["reason"] = json!("renderer_retired");
        return Ok(dto);
    }
    if row.is_none() {
        if !render {
            dto["state"] = json!(if expired { "expired" } else { "not_requested" });
            return Ok(dto);
        }
        if !store(ctx, &s, &rev, p).await? {
            dto["state"] = json!("mismatched");
            return Ok(dto);
        }
        row = current(ctx, &s, &rev, p).await?;
    }
    let r = row.ok_or(Problem::Internal)?;
    // Use extends an unpinned derivative's retention; a receipt citation pins it.
    let pinned = r.pinned || s.recorded;
    let expires: Option<String> = sqlx::query_scalar(
        "UPDATE artifact_derivatives SET last_used_at=now(), pinned=$3
          WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid
         RETURNING CASE WHEN pinned THEN NULL ELSE
                   to_char((last_used_at+make_interval(days=>$4)) AT TIME ZONE 'UTC',
                           'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') END",
    )
    .bind(&ctx.tenant)
    .bind(&r.id)
    .bind(pinned)
    .bind(RETENTION_DAYS)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let pages = sqlx::query(
        "SELECT page,kind,mime,sha256,size_bytes,width,height,truncated FROM artifact_derivative_pages
          WHERE tenant_id=$1::text::uuid AND derivative_id=$2::text::uuid ORDER BY page",
    )
    .bind(&ctx.tenant)
    .bind(&r.id)
    .fetch_all(&mut *ctx.tx)
    .await?
    .iter()
    .map(|p| {
        Ok(json!({"page":p.try_get::<i32,_>(0)?,"kind":p.try_get::<String,_>(1)?,
            "mime":p.try_get::<String,_>(2)?,"sha256":p.try_get::<String,_>(3)?,
            "bytes":p.try_get::<i32,_>(4)?,"width":p.try_get::<Option<i32>,_>(5)?,
            "height":p.try_get::<Option<i32>,_>(6)?,"truncated":p.try_get::<bool,_>(7)?}))
    })
    .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let lost = r.job_state == "failed" || r.lease_lost;
    dto["state"] = json!(match (r.job_state.as_str(), r.outcome.as_deref()) {
        _ if lost => "unavailable",
        ("completed", Some("available")) => "available",
        ("completed", Some(o @ ("unsupported" | "corrupted"))) => o,
        ("queued" | "leased", _) => "rendering",
        _ => "unavailable",
    });
    dto["reason"] = json!(if r.lease_lost {
        Some("worker_lost")
    } else if r.job_state == "failed" {
        Some("render_failed")
    } else {
        r.reason.as_deref()
    });
    dto["derivativeId"] = json!(r.id);
    dto["renderer"] = json!({"build":p.build,"profile":p.profile});
    dto["format"] = json!(r.format);
    dto["jobState"] = json!(r.job_state);
    dto["outputSha256"] = json!(r.output);
    dto["pages"] = json!(pages);
    dto["truncated"] = json!(r.truncated);
    dto["fidelityLoss"] = json!(r.fidelity);
    dto["pinned"] = json!(pinned);
    dto["createdAt"] = json!(r.created);
    dto["completedAt"] = json!(r.completed);
    dto["expiresAt"] = json!(expires);
    Ok(dto)
}

async fn status(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("taskId", &key)?;
        let sel = parse(raw.as_deref().unwrap_or(""), false)?;
        let dto = locate(&mut ctx, &key, &sel, false, &INERT).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>((HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

/// Request a derivative: rendered now by the inert profile, or the existing one returned.
async fn render(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        // Rendering stores a derivative: a reviewer's action, not a read (auditors may not).
        let mut ctx = scope(&app, &headers, None, "task.review").await?;
        let key = uuid_param("taskId", &key)?;
        let sel = parse(raw.as_deref().unwrap_or(""), false)?;
        let dto = locate(&mut ctx, &key, &sel, true, &INERT).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>((HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

/// The stored bytes of page `n` of an available derivative of profile `p`, bound to the digest the
/// manifest showed and hashed again, with the page's manifest entry and the derivative ID.
async fn stored_page(
    ctx: &mut TenantScope,
    key: &str,
    n: &str,
    sel: &Selection,
    p: &Profile,
) -> Result<(Value, Vec<u8>, String, i32), Problem> {
    let n: i32 = n
        .parse()
        .ok()
        .filter(|n| (0..200).contains(n))
        .ok_or_else(|| {
            Problem::ValidationDetail(
                "No such page.".into(),
                json!([crate::tenants::issue(
                    "page",
                    "Expected a page number from 0 to 199."
                )]),
            )
        })?;
    let dto = locate(ctx, key, sel, false, p).await?;
    if dto["state"] != "available" {
        return Err(Problem::Missing);
    }
    let summary = dto["pages"]
        .as_array()
        .and_then(|p| p.iter().find(|p| p["page"] == n))
        .filter(|p| p["sha256"].as_str() == sel.sha.as_deref())
        .ok_or(Problem::Missing)?
        .clone();
    let bytes: Vec<u8> = sqlx::query_scalar(
        "SELECT bytes FROM artifact_derivative_pages
          WHERE tenant_id=$1::text::uuid AND derivative_id=$2::text::uuid AND page=$3",
    )
    .bind(&ctx.tenant)
    .bind(dto["derivativeId"].as_str().ok_or(Problem::Internal)?)
    .bind(n)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    // The stored output must still be the bytes the manifest describes.
    if Some(digest(&bytes).as_str()) != sel.sha.as_deref() {
        return Err(Problem::Missing);
    }
    let id = dto["derivativeId"]
        .as_str()
        .ok_or(Problem::Internal)?
        .to_owned();
    Ok((summary, bytes, id, n))
}

/// The page `n` of an available inert derivative, bound to the digest the manifest showed.
async fn page_bytes(
    ctx: &mut TenantScope,
    key: &str,
    n: &str,
    sel: &Selection,
) -> Result<(Value, Vec<u8>), Problem> {
    let (summary, bytes, id, n) = stored_page(ctx, key, n, sel, &INERT).await?;
    let mut out = json!({"derivativeId":id,"page":n,"kind":summary["kind"],
        "mime":summary["mime"],"sha256":summary["sha256"],"truncated":summary["truncated"],
        "text":null,"table":null,"image":null});
    match summary["kind"].as_str() {
        Some("text") => {
            out["text"] = json!(std::str::from_utf8(&bytes).map_err(|_| Problem::Internal)?)
        }
        Some("table") => {
            out["table"] = serde_json::from_slice(&bytes).map_err(|_| Problem::Internal)?
        }
        Some("image") => {
            out["image"] = json!({"width":summary["width"],"height":summary["height"]})
        }
        _ => return Err(Problem::Internal),
    }
    Ok((out, bytes))
}

async fn page(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, n)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("taskId", &key)?;
        let sel = parse(raw.as_deref().unwrap_or(""), true)?;
        let (dto, _) = page_bytes(&mut ctx, &key, &n, &sel).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>((HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

/// The PNG bytes of an image page, validated again before they are served.
async fn image(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, n)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("taskId", &key)?;
        let sel = parse(raw.as_deref().unwrap_or(""), true)?;
        let (dto, bytes) = page_bytes(&mut ctx, &key, &n, &sel).await?;
        ctx.tx.commit().await?;
        if dto["kind"] != "image" || super::tasks::criterion_evidence::valid_png(&bytes).is_none() {
            return Err(Problem::Missing);
        }
        Ok::<_, Problem>(
            (
                HEADERS,
                [
                    (header::CONTENT_TYPE, "image/png"),
                    (header::CONTENT_DISPOSITION, "inline"),
                ],
                bytes,
            )
                .into_response(),
        )
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
