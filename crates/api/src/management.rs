use crate::App;
use aicos_api_core::metrics::{
    HttpMetrics, OperationalSample, PoolPhaseRow, PoolSample, render_gauges, render_pool_phases,
};
use axum::{
    body::{Body, Bytes},
    extract::{MatchedPath, Request, State},
    http::{Method, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use http_body::{Body as HttpBody, Frame, SizeHint};
use serde_json::json;
use sqlx::{Postgres, Row, pool::PoolConnection};
use std::{
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
    task::{Context, Poll},
    time::{Duration, Instant},
};
use tokio::time::timeout;

#[derive(Clone)]
pub struct Unmatched;
#[derive(Clone)]
pub struct RouteLabel(String);

/// Capture only dispatched route templates. The earlier parser and CORS middleware can finish a
/// request without ever routing it. Express labels those requests as unmatched.
pub async fn label(req: Request, next: Next) -> Response {
    let path = req
        .extensions()
        .get::<MatchedPath>()
        .map(|m| m.as_str().to_owned());
    let mut res = next.run(req).await;
    if res.extensions().get::<Unmatched>().is_none()
        && let Some(path) = path
    {
        let mut route = String::new();
        for segment in path.split('/').skip(1) {
            route.push('/');
            if let Some(param) = segment.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
                route.push(':');
                let mut upper = false;
                for c in param.chars() {
                    if c == '_' {
                        upper = true;
                    } else if upper {
                        route.push(c.to_ascii_uppercase());
                        upper = false;
                    } else {
                        route.push(c);
                    }
                }
            } else {
                route.push_str(segment);
            }
        }
        res.extensions_mut().insert(RouteLabel(route));
    }
    res
}

struct Observation {
    registry: Arc<Mutex<HttpMetrics>>,
    method: Method,
    route: String,
    status: i32,
    started: Instant,
}
impl Observation {
    fn finish(self) {
        self.registry.lock().expect("metrics lock").observe(
            &self.route,
            self.method.as_str(),
            self.status,
            self.started.elapsed().as_secs_f64(),
        );
    }
}

struct TimedBody {
    body: Body,
    observation: Option<Observation>,
}
impl HttpBody for TimedBody {
    type Data = Bytes;
    type Error = axum::Error;
    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, axum::Error>>> {
        let frame = Pin::new(&mut self.body).poll_frame(cx);
        if (matches!(frame, Poll::Ready(None))
            || (matches!(frame, Poll::Ready(Some(Ok(_)))) && self.body.is_end_stream()))
            && let Some(o) = self.observation.take()
        {
            o.finish();
        }
        frame
    }
    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }
}

pub async fn observe(
    State(registry): State<Arc<Mutex<HttpMetrics>>>,
    req: Request,
    next: Next,
) -> Response {
    let started = Instant::now();
    let method = req.method().clone();
    let res = next.run(req).await;
    let (mut parts, body) = res.into_parts();
    let route = parts
        .extensions
        .remove::<RouteLabel>()
        .map_or_else(|| "unmatched".to_owned(), |r| r.0);
    let observation = Observation {
        registry,
        method,
        route,
        status: i32::from(parts.status.as_u16()),
        started,
    };
    if body.is_end_stream() {
        observation.finish();
        Response::from_parts(parts, body)
    } else {
        Response::from_parts(
            parts,
            Body::new(TimedBody {
                body,
                observation: Some(observation),
            }),
        )
    }
}

struct Waiting<'a>(&'a AtomicU32);
impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

impl App {
    pub async fn acquire(&self) -> Result<PoolConnection<Postgres>, sqlx::Error> {
        // A connection that can still be opened is not waiting for an existing lease to end.
        let _waiting = if self.db.num_idle() == 0
            && self.db.size() >= self.db.options().get_max_connections()
        {
            self.waiting.fetch_add(1, Ordering::Relaxed);
            Some(Waiting(&self.waiting))
        } else {
            None
        };
        self.db.acquire().await
    }
}

async fn operational(app: &App) -> Result<OperationalSample, sqlx::Error> {
    let mut conn = app.acquire().await?;
    let r=sqlx::query("SELECT outbox_unpublished::bigint as outbox, trunc(extract(epoch FROM observed_at)*1000)::double precision as observed,
        trunc(extract(epoch FROM outbox_oldest_unpublished_at)*1000)::double precision as oldest,
        trunc(extract(epoch FROM relay_last_success_at)*1000)::double precision as relay,
        trunc(extract(epoch FROM scheduler_last_success_at)*1000)::double precision as scheduler FROM auth.operational_metrics()")
        .fetch_one(&mut *conn).await?;
    Ok(OperationalSample {
        outbox: r.try_get("outbox")?,
        observed_ms: r.try_get("observed")?,
        oldest_ms: r.try_get("oldest")?,
        relay_ms: r.try_get("relay")?,
        scheduler_ms: r.try_get("scheduler")?,
    })
}

/// ADR-0196: private pool job phase aggregates (bounded labels; no tenant, job or run ids).
async fn pool_phases(app: &App) -> Result<Vec<PoolPhaseRow>, sqlx::Error> {
    let mut conn = app.acquire().await?;
    let rows = sqlx::query(
        "SELECT phase, kind, detail, n, timed, sum_ms, buckets, polls FROM auth.pool_job_phase_metrics()",
    )
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|r| {
            Ok(PoolPhaseRow {
                phase: r.try_get("phase")?,
                kind: r.try_get("kind")?,
                detail: r.try_get("detail")?,
                count: r.try_get("n")?,
                timed: r.try_get("timed")?,
                sum_ms: r.try_get("sum_ms")?,
                buckets: r.try_get("buckets")?,
                polls: r.try_get("polls")?,
            })
        })
        .collect()
}

/// ADR-0200: the trace export gap (pending spans, oldest age), across tenants, without ids.
async fn trace_gap(app: &App) -> Result<(i64, i64, f64), sqlx::Error> {
    let mut conn = app.acquire().await?;
    let r = sqlx::query(
        "SELECT pending, failing, coalesce(extract(epoch FROM clock_timestamp() - oldest_pending_at), 0)::float8 AS age FROM auth.trace_export_metrics()",
    )
    .fetch_one(&mut *conn)
    .await?;
    Ok((
        r.try_get("pending")?,
        r.try_get("failing")?,
        r.try_get("age")?,
    ))
}

fn reply(status: StatusCode, message: &str) -> Response {
    (
        status,
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        json!({"status":message}).to_string(),
    )
        .into_response()
}

pub async fn serve(State(app): State<App>, req: Request) -> Response {
    if req.method() != Method::GET {
        return reply(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed");
    }
    let path = req.uri().path_and_query().map_or("", |p| p.as_str());
    match path {
        "/health/live" => reply(StatusCode::OK, "ok"),
        "/health/ready" => {
            let probe = async {
                let mut conn = app.acquire().await?;
                sqlx::query("SELECT 1").execute(&mut *conn).await
            };
            if matches!(timeout(Duration::from_secs(2), probe).await, Ok(Ok(_))) {
                reply(StatusCode::OK, "ready")
            } else {
                reply(StatusCode::SERVICE_UNAVAILABLE, "not_ready")
            }
        }
        "/metrics" => {
            let ops = timeout(Duration::from_secs(2), operational(&app))
                .await
                .ok()
                .and_then(Result::ok);
            let total = app.db.size();
            let pool = PoolSample {
                total,
                idle: (app.db.num_idle() as u32).min(total),
                max: app.db.options().get_max_connections(),
                waiting: app.waiting.load(Ordering::Relaxed),
            };
            let phases = timeout(Duration::from_secs(2), pool_phases(&app))
                .await
                .ok()
                .and_then(Result::ok);
            let mut body = app.metrics.lock().expect("metrics lock").render();
            body.push_str(&render_gauges(Some(pool), ops));
            body.push_str(&render_pool_phases(phases.as_deref()));
            let gap = timeout(Duration::from_secs(2), trace_gap(&app))
                .await
                .ok()
                .and_then(Result::ok);
            body.push_str(&crate::trace_export::render_metrics(
                crate::trace_export::Config::from_env()
                    .ok()
                    .flatten()
                    .is_some(),
                gap,
                crate::trace_export::gap_alert_seconds(),
            ));
            (
                [
                    (
                        header::CONTENT_TYPE,
                        "text/plain; version=0.0.4; charset=utf-8",
                    ),
                    (header::CACHE_CONTROL, "no-store"),
                ],
                body,
            )
                .into_response()
        }
        _ => reply(StatusCode::NOT_FOUND, "not_found"),
    }
}
