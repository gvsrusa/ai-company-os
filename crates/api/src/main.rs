mod auth;
mod http;
mod identity;
mod tenants;

use aicos_api_core::RateLimiter;
use anyhow::{Context, Result, ensure};
use axum::{Json, Router, middleware, routing::get};
use serde_json::json;
use sqlx::{PgPool, postgres::PgPoolOptions};
use std::{env, sync::Arc, time::Duration};
use tokio::net::TcpListener;

#[derive(Clone)]
struct App {
    tenant_limit: Arc<std::sync::Mutex<RateLimiter>>,
    db: PgPool,
    verifier: Arc<auth::Verifier>,
}

async fn shutdown() {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("SIGTERM");
        tokio::select! { _ = tokio::signal::ctrl_c() => (), _ = term.recv() => () }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let port: u16 = env::var("API_PORT")
        .unwrap_or_else(|_| "4000".into())
        .parse()?;
    let max: u32 = env::var("DATABASE_POOL_MAX")
        .unwrap_or_else(|_| "10".into())
        .parse()?;
    ensure!((1..=100).contains(&max), "invalid DATABASE_POOL_MAX");
    let opts = aicos_postgres::connect_options(
        &env::var("DATABASE_URL").context("DATABASE_URL is required")?,
    )?;
    ensure!(
        !matches!(opts.get_username(), "postgres" | "aicos_owner"),
        "DATABASE_URL must use the runtime role"
    );
    let db = PgPoolOptions::new()
        .max_connections(max)
        .acquire_timeout(Duration::from_secs(10))
        .connect_lazy_with(
            opts.application_name("aicos-api")
                .options([("statement_timeout", "10000")]),
        );
    let limit = env::var("TENANT_CREATE_LIMIT_PER_MIN")
        .unwrap_or_else(|_| "10".into())
        .parse::<u32>()?;
    ensure!(
        (1..=1000).contains(&limit),
        "invalid TENANT_CREATE_LIMIT_PER_MIN"
    );
    let state = App {
        tenant_limit: Arc::new(std::sync::Mutex::new(RateLimiter::new(limit, 60_000))),
        db: db.clone(),
        verifier: Arc::new(auth::Verifier::new(
            env::var("OIDC_ISSUER")?,
            env::var("OIDC_AUDIENCE")?,
            env::var("OIDC_JWKS_URL")?,
        )?),
    };
    let router = Router::new()
        .route(
            "/health/live",
            get(|| async { Json(json!({"status":"ok"})) }),
        )
        .route("/v1/me", get(identity::me))
        .route("/v1/tenants", axum::routing::post(tenants::create))
        .route("/v1/tenants/{tenant_id}", get(identity::tenant))
        .fallback(http::missing)
        .layer(middleware::from_fn(http::headers))
        .with_state(state);
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    println!("listening on {}", listener.local_addr()?);
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown())
        .await?;
    db.close().await;
    Ok(())
}
