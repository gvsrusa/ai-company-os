//! Tenant-scoped run inspector reads.
mod brief;
mod events;
pub(super) use events::PAGE_SIZE;
mod evidence;
pub(super) mod files;
mod leases;
mod pool_timeline;
pub(crate) mod publication;
mod trace;

use super::{TenantScope, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
};
use axum::{
    extract::{Extension, Path, RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};

async fn visible_run(ctx: &mut TenantScope, run: &str) -> Result<(), Problem> {
    sqlx::query("SELECT 1 FROM agent_runs WHERE tenant_id=$1::text::uuid AND id=$2::text::uuid")
        .bind(&ctx.tenant)
        .bind(run)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    Ok(())
}

pub async fn attempts(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let run = uuid_param("runId", &run)?;
        visible_run(&mut ctx, &run).await?;
        let dto = leases::timeline(&mut ctx.tx, &ctx.tenant, &run).await?;
        ctx.tx.commit().await?;
        Ok(Entity(dto).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

/// ADR-0196: the phases of the run's private pool jobs, with who observed each.
pub async fn pool_timeline(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let run = uuid_param("runId", &run)?;
        visible_run(&mut ctx, &run).await?;
        let dto = pool_timeline::read(&mut ctx.tx, &ctx.tenant, &run).await?;
        ctx.tx.commit().await?;
        Ok(Entity(dto).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

/// ADR-0200: the run's spans (and its review runs'), with observers and export state.
pub async fn trace(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let run = uuid_param("runId", &run)?;
        visible_run(&mut ctx, &run).await?;
        let dto = trace::read(&mut ctx.tx, &ctx.tenant, &run).await?;
        ctx.tx.commit().await?;
        Ok(Entity(dto).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

pub async fn events(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let run = uuid_param("runId", &run)?;
        let (after, limit) = events::page_query(raw.as_deref().unwrap_or(""))?;
        visible_run(&mut ctx, &run).await?;
        let dto = events::page(&mut ctx, &run, after, limit).await?;
        ctx.tx.commit().await?;
        Ok(Entity(dto).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

pub async fn evidence(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let run = uuid_param("runId", &run)?;
        visible_run(&mut ctx, &run).await?;
        let dto = evidence::read(&mut ctx, &run).await?;
        ctx.tx.commit().await?;
        Ok(Entity(dto).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

pub async fn files(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    inspect_files(&app, &id, &run, &headers, raw, false).await
}
pub async fn compare(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    inspect_files(&app, &id, &run, &headers, raw, true).await
}
async fn inspect_files(
    app: &App,
    id: &RequestId,
    run: &str,
    headers: &HeaderMap,
    raw: Option<String>,
    compare: bool,
) -> Response {
    let result = async {
        let mut ctx = scope(app, headers, None, "run.read").await?;
        let run = uuid_param("runId", run)?;
        let query = files::Query::parse(raw.as_deref().unwrap_or(""), compare)?;
        visible_run(&mut ctx, &run).await?;
        let dto = files::view(&mut ctx, &run, query).await?;
        ctx.tx.commit().await?;
        Ok(Entity(dto).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(id))
}

#[derive(Clone, Copy)]
pub enum ReviewView {
    Brief,
    Feedback,
}

pub fn review(view: ReviewView) -> axum::routing::MethodRouter<App> {
    axum::routing::get(
        move |State(app): State<App>,
              Extension(id): Extension<RequestId>,
              Path(run): Path<String>,
              headers: HeaderMap| async move {
            let result = async {
                let mut ctx = scope(&app, &headers, None, "run.read").await?;
                let run = uuid_param("runId", &run)?;
                let dto = match view {
                    ReviewView::Brief => brief::read(&mut ctx, &run).await?,
                    ReviewView::Feedback => {
                        let raw: String = sqlx::query_scalar(include_str!("runs/feedback.sql"))
                            .bind(&run)
                            .fetch_optional(&mut *ctx.tx)
                            .await?
                            .ok_or(Problem::Missing)?;
                        serde_json::from_str(&raw).map_err(|_| Problem::Internal)?
                    }
                };
                ctx.tx.commit().await?;
                Ok::<_, Problem>(Entity(dto).into_response())
            }
            .await;
            result.unwrap_or_else(|e| e.response(&id))
        },
    )
}
