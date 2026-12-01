mod manual;
pub(crate) mod schedule;
use super::{Tx, change::Change, ensure_company, input, query, scope, uuid_param, write};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::{Extension, Path, RawQuery, Request, State},
    http::{HeaderMap, Method},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/reconciliation",
            post(manual::run),
        )
        .route(
            "/v1/companies/{company_id}/reconciliation-schedule",
            get(schedule).put(schedule),
        )
        .route("/v1/companies/{company_id}/reconciliation-runs", get(runs))
        .route("/v1/companies/{company_id}/drift-findings", get(findings))
        .route("/v1/drift-findings/{finding_id}/resolve", post(resolve))
}
fn parse(raw: &str) -> Result<Value, Problem> {
    serde_json::from_str(raw).map_err(|_| Problem::Internal)
}
const STALE: Problem =
    Problem::PreconditionFailed("If-Match does not match the current version.", None);
async fn schedule_view(tx: &mut Tx, company: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(include_str!("reconciliation/schedule.sql"))
        .bind(company)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    parse(&raw)
}
async fn schedule(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    schedule_for(&app, &id, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn schedule_for(
    app: &App,
    id: &RequestId,
    raw: &str,
    req: Request,
) -> Result<Response, Problem> {
    let updating = req.method() == Method::PUT;
    let mut ctx = scope(
        app,
        req.headers(),
        None,
        if updating {
            "integration.manage"
        } else {
            "run.read"
        },
    )
    .await?;
    let company = uuid_param("companyId", raw)?;
    if !updating {
        let view = schedule_view(&mut ctx.tx, &company).await?;
        ctx.tx.commit().await?;
        return Ok(write::versioned(view));
    }
    let expected = write::expected_or_zero(req.headers())?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let interval = input::bounded_integer(body, "intervalMinutes", 0, 15, 10080, &mut errors);
    if !body.contains_key("intervalMinutes") {
        errors.push(issue(
            "intervalMinutes",
            "Invalid input: expected number, received undefined",
        ));
    }
    let enabled = body.get("enabled").and_then(Value::as_bool);
    if enabled.is_none() {
        errors.push(issue(
            "enabled",
            &format!(
                "Invalid input: expected boolean, received {}",
                type_name(body.get("enabled"))
            ),
        ));
    }
    input::check_keys(body, &["intervalMinutes", "enabled"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    ensure_company(&mut ctx.tx, &company).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("reconciliation-schedule:{company}"))
        .execute(&mut *ctx.tx)
        .await?;
    let old: Option<i32> = sqlx::query_scalar(
        "SELECT version FROM reconciliation_schedules WHERE company_id=$1::text::uuid FOR UPDATE",
    )
    .bind(&company)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if i64::from(old.unwrap_or(0)) != expected {
        return Err(STALE);
    }
    if old.is_none() {
        sqlx::query("INSERT INTO reconciliation_schedules (company_id,tenant_id,interval_minutes,enabled,next_run_at,created_by,updated_by)
            VALUES ($1::text::uuid,$2::text::uuid,$3,$4,date_trunc('milliseconds',clock_timestamp()),$5::text::uuid,$5::text::uuid)")
            .bind(&company).bind(&ctx.tenant).bind(interval).bind(enabled).bind(&ctx.user).execute(&mut *ctx.tx).await?;
    } else {
        sqlx::query("UPDATE reconciliation_schedules SET interval_minutes=$2,enabled=$3,updated_by=$4::text::uuid,
            next_run_at=CASE WHEN $3 AND NOT enabled THEN date_trunc('milliseconds',clock_timestamp())
            ELSE LEAST(date_trunc('milliseconds',next_run_at),date_trunc('milliseconds',clock_timestamp())+make_interval(mins=>$2)) END WHERE company_id=$1::text::uuid")
            .bind(&company).bind(interval).bind(enabled).bind(&ctx.user).execute(&mut *ctx.tx).await?;
    }
    let view = schedule_view(&mut ctx.tx, &company).await?;
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&company,kind:"company",version:1}
        .record(&mut ctx.tx,"reconciliation_schedule.updated","ReconciliationScheduleUpdated",
            json!({"from":old.unwrap_or(0),"to":view["version"],"intervalMinutes":interval,"enabled":enabled}),
            json!({"companyId":company,"intervalMinutes":interval,"enabled":enabled})).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(view))
}

async fn runs(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let company = uuid_param("companyId", &company)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let rows: Vec<String> = sqlx::query_scalar(include_str!("reconciliation/runs.sql"))
            .bind(&company)
            .fetch_all(&mut *ctx.tx)
            .await?;
        let items = rows
            .iter()
            .map(|r| parse(r))
            .collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

async fn findings(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result=async{
        let mut ctx=scope(&app,&headers,None,"catalog.read").await?;
        let company=uuid_param("companyId",&company)?;
        let fields=query::fields(raw.as_deref().unwrap_or(""));
        let mut errors=Vec::new();
        for (field,values) in [("status",&["open","resolved","all"][..]),("kind",&["api_spec_drift","stale_repository","stale_dependency","consumer_missing_version"][..])]{
            if let Some(value)=fields.get(field) && !value.as_str().is_some_and(|s|values.contains(&s)){
                let options=values.iter().map(|s|json!(s).to_string()).collect::<Vec<_>>().join("|");
                errors.push(issue(field,&format!("Invalid option: expected one of {options}")));
            }
        }
        let limit=query::integer(&fields,"limit",100,1,Some(200),&mut errors);
        input::check_keys(&fields,&["status","kind","limit"],&mut errors);
        if !errors.is_empty(){return Err(input::invalid(errors));}
        ensure_company(&mut ctx.tx,&company).await?;
        let rows:Vec<String>=sqlx::query_scalar(concat!(include_str!("reconciliation/finding.sql"),
            " WHERE company_id=$1::text::uuid AND ($2='all' OR ($2='open')=(resolved_at IS NULL)) AND ($3::text IS NULL OR kind=$3) ORDER BY detected_at DESC,id LIMIT $4"))
            .bind(&company).bind(fields.get("status").and_then(Value::as_str).unwrap_or("open")).bind(fields.get("kind").and_then(Value::as_str)).bind(limit+1).fetch_all(&mut *ctx.tx).await?;
        let items=rows.iter().take(limit as usize).map(|r|parse(r)).collect::<Result<Vec<_>,_>>()?;
        ctx.tx.commit().await?;
        Ok::<_,Problem>(Entity(json!({"items":items,"truncated":rows.len()>limit as usize})).into_response())
    }.await;
    result.unwrap_or_else(|e| e.response(&id))
}

async fn resolve(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    resolve_finding(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn resolve_finding(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let key = uuid_param("findingId", key)?;
    let expected = write::expected(req.headers())?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let reason = input::text(body.get("reason"), "reason", 1, 1000, &mut errors);
    input::check_keys(body, &["reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let r=sqlx::query("SELECT version,resolved_at IS NOT NULL AS closed FROM drift_findings WHERE id=$1::text::uuid FOR UPDATE")
        .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    if i64::from(r.try_get::<i32, _>("version")?) != expected {
        return Err(STALE);
    }
    if r.try_get("closed")? {
        return Err(Problem::ResourceConflict(
            "This drift finding is already resolved.",
        ));
    }
    sqlx::query("UPDATE drift_findings SET resolved_at=date_trunc('milliseconds',clock_timestamp()),resolved_by=$2::text::uuid,resolution='resolved',resolution_reason=$3 WHERE id=$1::text::uuid")
        .bind(&key).bind(&ctx.user).bind(reason).execute(&mut *ctx.tx).await?;
    let raw: String = sqlx::query_scalar(concat!(
        include_str!("reconciliation/finding.sql"),
        " WHERE id=$1::text::uuid"
    ))
    .bind(&key)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let finding = parse(&raw)?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "drift_finding",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "drift.resolved",
        "DriftResolved",
        json!({"kind":finding["kind"],"subjectId":finding["subjectId"],"reason":reason}),
        json!({"findingId":key,"companyId":finding["companyId"],"kind":finding["kind"]}),
    )
    .await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(finding))
}
