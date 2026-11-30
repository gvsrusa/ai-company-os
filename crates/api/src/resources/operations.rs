mod delivery;
mod holds;
mod limits;
mod reconciliation;
mod usage;
use super::{Page, PageKind, Position, change::Change, input, query, scope, uuid_param, write};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::{Extension, Path, RawQuery, Request, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::{get, put},
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/tenants/{tenant_id}/work-queue",
            axum::routing::get(super::work_queue::list),
        )
        .route("/v1/tenants/{tenant_id}/operations", get(summary))
        .route(
            "/v1/projects/{project_id}/spend-limit",
            get(limits::get).put(limits::put),
        )
        .route(
            "/v1/tenants/{tenant_id}/ledger-workers",
            get(ledger_workers),
        )
        .route("/v1/tenants/{tenant_id}/delivery-cost", get(delivery::read))
        .route("/v1/tenants/{tenant_id}/audit-events", get(audit))
        .route(
            "/v1/projects/{project_id}/spend-limit/holds",
            get(holds::read),
        )
        .route("/v1/tenants/{tenant_id}/usage", get(usage::month))
        .route(
            "/v1/projects/{project_id}/spend-limit/holds/{reservation_id}/reconciliation",
            get(reconciliation::preview).post(reconciliation::settle),
        )
        .route("/v1/projects/{project_id}/spend-target", put(usage::target))
}

fn parse(raw: &str) -> Result<Value, Problem> {
    serde_json::from_str(raw).map_err(|_| Problem::Internal)
}

async fn audit(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tenant): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    audit_page(&app, &headers, &tenant, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|err| err.response(&id))
}

fn position(app: &App, list: &str, token: Option<&str>) -> Result<Option<Position>, Problem> {
    token
        .map(|t| {
            app.cursors
                .open(list, t)
                .and_then(|v| serde_json::from_str(&v).ok())
                .ok_or(Problem::Cursor)
        })
        .transpose()
}

fn next_cursor(
    app: &App,
    list: &str,
    rows: &[sqlx::postgres::PgRow],
    limit: usize,
) -> Result<Option<String>, Problem> {
    if rows.len() <= limit {
        return Ok(None);
    }
    let row = &rows[limit - 1];
    let pos = Position {
        ts: row.try_get("cursor_ts")?,
        id: row.try_get("id")?,
    };
    let payload = serde_json::to_string(&pos).map_err(|_| Problem::Internal)?;
    Ok(Some(app.cursors.seal(list, &payload)))
}

async fn audit_page(
    app: &App,
    headers: &HeaderMap,
    tenant: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, Some(tenant), "audit.read").await?;
    let page = Page::parse(raw, PageKind::Standard)?;
    let list = format!("audit:{}", ctx.tenant);
    let after = position(app, &list, page.cursor.as_deref())?;
    let rows = sqlx::query(r#"SELECT id::text, created_at::text AS cursor_ts, json_build_object(
        'id',id,'actorType',actor_type,'actorId',actor_id,'action',action,'resourceType',resource_type,'resourceId',resource_id,
        'correlationId',correlation_id,'metadata',event_metadata,'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )::text AS item FROM audit_events WHERE ($1::text IS NULL OR (created_at,id)<($1::text::timestamptz,$2::text::uuid))
    ORDER BY created_at DESC,id DESC LIMIT $3"#)
        .bind(after.as_ref().map(|p| &p.ts))
        .bind(after.as_ref().map(|p| &p.id))
        .bind((page.limit+1) as i64)
        .fetch_all(&mut *ctx.tx).await?;
    let items = rows
        .iter()
        .take(page.limit)
        .map(|r| parse(r.try_get("item")?))
        .collect::<Result<Vec<_>, Problem>>()?;
    let next = next_cursor(app, &list, &rows, page.limit)?;
    ctx.tx.commit().await?;
    Ok(Entity(json!({"items": items, "nextCursor": next})).into_response())
}

async fn ledger_workers(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tenant): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let ctx = scope(&app, &headers, Some(&tenant), "run.read").await?;
        ctx.tx.commit().await?;
        let state = app.execution.ledger_worker_state().await;
        Ok::<_, Problem>(
            Entity(json!({"state":state.name(),"message":state.message()})).into_response(),
        )
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

async fn summary(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tenant): Path<String>,
    headers: HeaderMap,
) -> Response {
    use chrono::{Duration, DurationRound, SecondsFormat, TimeDelta, Utc};
    let result = async {
        let mut ctx = scope(&app, &headers, Some(&tenant), "run.read").await?;
        let now = Utc::now()
            .duration_trunc(TimeDelta::milliseconds(1))
            .map_err(|_| Problem::Internal)?;
        let pending = super::approvals::center::count(&mut ctx).await?;
        let report: String = sqlx::query_scalar(include_str!("operations/summary.sql"))
            .bind(now - Duration::days(7))
            .bind(pending)
            .bind(now - Duration::days(1))
            .fetch_one(&mut *ctx.tx)
            .await?;
        let reliability: String = sqlx::query_scalar(include_str!("operations/reliability.sql"))
            .bind(now - Duration::days(30))
            .bind(now)
            .fetch_one(&mut *ctx.tx)
            .await?;
        let mut body = parse(&report)?;
        body["reliability"] = parse(&reliability)?;
        ctx.tx.commit().await?;
        body["generatedAt"] = json!(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true));
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
