use crate::http::Entity;
mod auth;
mod http;
mod idempotency;
mod identity;
mod jobs;
mod management;
mod request;
mod resources;
mod runtime_retirement;
mod tenants;
mod trace_export;

use aicos_api_core::RateLimiter;
use anyhow::{Context, Result, ensure};
use axum::{Router, middleware, routing::get};
use serde_json::json;
use sqlx::{PgPool, postgres::PgPoolOptions};
use std::{env, sync::Arc, time::Duration};
use tokio::net::TcpListener;

#[derive(Clone)]
struct App {
    service_signing: Arc<resources::service_tokens::Signing>,
    execution: Arc<aicos_temporal::ExecutionService>,
    work_key: Option<Arc<zeroize::Zeroizing<String>>>,
    renderer: Arc<aicos_render::Renderer>,
    external_db: Arc<aicos_integrations::Connector>,
    outbound: Arc<aicos_outbound::Transport>,
    provider_http: Option<reqwest::Client>,
    loopback_integrations: bool,
    loopback_models: bool,
    push_public_key: Option<Arc<str>>,
    push_vapid: Option<Arc<aicos_push::Vapid>>,
    pools: Arc<resources::pool::Access>,
    keyring: Option<Arc<aicos_vault::Keyring>>,
    local_git_root: Option<Arc<str>>,
    metrics: Arc<std::sync::Mutex<aicos_api_core::metrics::HttpMetrics>>,
    waiting: Arc<std::sync::atomic::AtomicU32>,
    signal_webhook_limit: Arc<std::sync::Mutex<RateLimiter>>,
    redeem_limit: Arc<std::sync::Mutex<RateLimiter>>,
    tenant_limit: Arc<std::sync::Mutex<RateLimiter>>,
    cursors: Arc<aicos_api_core::CursorCodec>,
    db: PgPool,
    verifier: Arc<auth::Verifier>,
}

fn work_key() -> Result<Option<zeroize::Zeroizing<String>>> {
    let key = env::var("WORKER_ENVELOPE_KEY")
        .ok()
        .map(zeroize::Zeroizing::new);
    ensure!(
        key.as_ref().is_none_or(|k| k.encode_utf16().count() >= 32),
        "WORKER_ENVELOPE_KEY must be at least 32 characters"
    );
    Ok(key)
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
    // ADR-0204: operator commands on the migration role; they need no API configuration.
    if let Some(command) = env::args().nth(1)
        && matches!(command.as_str(), "retire-runtime" | "unretire-runtime")
    {
        let argv: Vec<String> = env::args().skip(2).collect();
        let out = runtime_retirement::run(&command, &argv).await?;
        println!("{}", serde_json::to_string(&out)?);
        return Ok(());
    }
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
    if env::args().nth(1).as_deref() == Some("reconcile-run-outcomes") {
        ensure!(
            env::args().len() <= 3,
            "usage: aicos-api reconcile-run-outcomes [first-check-after-seconds]"
        );
        let after = env::args()
            .nth(2)
            .map(|s| s.parse::<i32>())
            .transpose()?
            .unwrap_or(300);
        ensure!(after >= 0, "first-check-after-seconds must be nonnegative");
        let execution = aicos_temporal::ExecutionService::from_env()?;
        let report = resources::outcomes::schedule::reconcile(&db, &execution, after)
            .await
            .map_err(|e| anyhow::anyhow!("{}", e.description().2))?;
        println!("{}", serde_json::to_string(&report)?);
        return Ok(());
    }
    if let Some(command) = env::args().nth(1)
        && matches!(
            command.as_str(),
            "reconcile-cancellations" | "reconcile-dispatches" | "reconcile-plan-dispatches"
        )
    {
        ensure!(env::args().len() == 2, "unexpected arguments for {command}");
        let execution = aicos_temporal::ExecutionService::from_env()?;
        if command != "reconcile-cancellations" {
            let signing_key = work_key()?.context("WORKER_ENVELOPE_KEY is required")?;
            let dispatcher = resources::dispatch::Dispatcher {
                db: &db,
                execution: &execution,
                signing_key: signing_key.as_bytes(),
            };
            let pass = if command == "reconcile-plan-dispatches" {
                dispatcher.reconcile_plans().await?
            } else {
                dispatcher.reconcile().await?
            };
            println!("{}", serde_json::to_string(&pass)?);
        } else {
            let pass = resources::cancellation::reconcile(&db, &execution).await?;
            println!("{}", serde_json::to_string(&pass)?);
        }
        return Ok(());
    }
    let limit = env::var("TENANT_CREATE_LIMIT_PER_MIN")
        .unwrap_or_else(|_| "10".into())
        .parse::<u32>()?;
    ensure!(
        (1..=1000).contains(&limit),
        "invalid TENANT_CREATE_LIMIT_PER_MIN"
    );
    let cursor_key = env::var("CURSOR_HMAC_KEY").context("CURSOR_HMAC_KEY is required")?;
    ensure!(
        cursor_key.chars().count() >= 32,
        "CURSOR_HMAC_KEY must be at least 32 characters"
    );
    let local_git_enabled = match env::var("ALLOW_LOCAL_GIT_REPOSITORIES").as_deref() {
        Ok("true") => true,
        Ok("false") => false,
        Err(_) => matches!(env::var("NODE_ENV").as_deref(), Ok("development" | "test")),
        _ => anyhow::bail!("invalid ALLOW_LOCAL_GIT_REPOSITORIES"),
    };
    let root = env::var("LOCAL_GIT_ROOT").ok();
    ensure!(
        root.as_ref().is_none_or(|s| s.starts_with('/')),
        "LOCAL_GIT_ROOT must be an absolute path"
    );
    let master_ref = env::var("SECRET_STORE_MASTER_KEY_REF").unwrap_or_default();
    let keyring = if master_ref.trim().is_empty() {
        None
    } else {
        let development = matches!(env::var("NODE_ENV").as_deref(), Ok("development" | "test"));
        Some(Arc::new(aicos_vault::Keyring::parse(
            &master_ref,
            development,
            |key| env::var(key).ok(),
        )?))
    };
    let push = aicos_push::Vapid::load(
        &env::var("VAPID_PUBLIC_KEY").unwrap_or_default(),
        &env::var("VAPID_PRIVATE_KEY").unwrap_or_default(),
        &env::var("VAPID_SUBJECT").unwrap_or_default(),
    )?;
    let loopback_models = match env::var("ALLOW_LOOPBACK_MODEL_ENDPOINTS").as_deref() {
        Ok("true") => true,
        Ok("false") => false,
        Err(_) | Ok("") => matches!(env::var("NODE_ENV").as_deref(), Ok("development" | "test")),
        _ => anyhow::bail!("ALLOW_LOOPBACK_MODEL_ENDPOINTS must be true or false"),
    };
    let loopback_integrations = match env::var("ALLOW_LOOPBACK_INTEGRATION_TARGETS").as_deref() {
        Ok("true") => true,
        Ok("false") => false,
        Err(_) | Ok("") => matches!(env::var("NODE_ENV").as_deref(), Ok("development" | "test")),
        _ => anyhow::bail!("ALLOW_LOOPBACK_INTEGRATION_TARGETS must be true or false"),
    };
    let trust = aicos_outbound::tls::Trust::standalone()?;
    let renderer = aicos_render::Renderer::new(
        env::var_os("AICOS_RENDER_NODE")
            .unwrap_or_else(|| "node".into())
            .into(),
        env::var_os("AICOS_PLAYWRIGHT_DRIVER")
            .unwrap_or_else(|| "apps/api/node_modules/playwright-core/cli.js".into())
            .into(),
        env::var_os("AICOS_AXE_SOURCE")
            .unwrap_or_else(|| "apps/api/node_modules/axe-core/axe.min.js".into())
            .into(),
    );
    let signal_limit = env::var("SIGNAL_WEBHOOK_IP_LIMIT_PER_MIN")
        .unwrap_or_else(|_| "600".into())
        .parse::<u32>()?;
    ensure!(
        (1..=100_000).contains(&signal_limit),
        "invalid SIGNAL_WEBHOOK_IP_LIMIT_PER_MIN"
    );
    ensure!(
        aicos_authz::can("service", "signals.ingest"),
        "service principal requires signals.ingest"
    );
    let state = App {
        service_signing: Arc::new(resources::service_tokens::Signing::from_env(&env::var(
            "OIDC_ISSUER",
        )?)?),
        execution: Arc::new(aicos_temporal::ExecutionService::from_env()?),
        work_key: work_key()?.map(Arc::new),
        renderer: Arc::new(renderer),
        outbound: Arc::new(aicos_outbound::Transport::with_trust(&trust)?),
        provider_http: http::provider_client(&trust).ok(),
        external_db: Arc::new(aicos_integrations::Connector::with_trust(&trust)?),
        loopback_integrations,
        loopback_models,
        push_public_key: push.as_ref().map(|key| Arc::from(key.public_key.as_str())),
        push_vapid: push.map(Arc::new),
        pools: Arc::new(resources::pool::Access::from_env()?),
        keyring,
        local_git_root: root.filter(|_| local_git_enabled).map(Arc::from),
        metrics: Default::default(),
        waiting: Default::default(),
        cursors: Arc::new(aicos_api_core::CursorCodec::new(cursor_key.as_bytes())),
        signal_webhook_limit: Arc::new(std::sync::Mutex::new(RateLimiter::new(
            signal_limit,
            60_000,
        ))),
        redeem_limit: Arc::new(std::sync::Mutex::new(RateLimiter::new(10, 60_000))),
        tenant_limit: Arc::new(std::sync::Mutex::new(RateLimiter::new(limit, 60_000))),
        db: db.clone(),
        verifier: Arc::new(auth::Verifier::new(
            env::var("OIDC_ISSUER")?,
            env::var("OIDC_AUDIENCE")?,
            env::var("OIDC_JWKS_URL")?,
        )?),
    };
    let arguments: Vec<_> = env::args().skip(1).collect();
    if !arguments.is_empty() {
        return jobs::command(&state, &arguments).await;
    }
    use resources::catalog::{
        self, View,
        entries::{self, Entry},
        write::Kind,
    };
    use resources::membership::{self, Transition};
    let router = Router::new()
        .route(
            "/health/live",
            get(|| async { Entity(json!({"status":"ok"})) }),
        )
        .route(
            "/.well-known/aicos-service-jwks.json",
            get(resources::service_tokens::jwks),
        )
        .route(
            "/v1/service-tokens",
            axum::routing::post(resources::service_tokens::exchange),
        )
        .route("/v1/me", get(identity::me))
        .route("/v1/tenants", axum::routing::post(tenants::create))
        .route("/v1/tenants/{tenant_id}", get(identity::tenant))
        .route(
            "/v1/tenants/{tenant_id}/members",
            get(resources::people::members),
        )
        .route(
            "/v1/tenants/{tenant_id}/members/{user_id}/design-roles",
            axum::routing::put(membership::roles),
        )
        .route(
            "/v1/tenants/{tenant_id}/members/{user_id}/suspension",
            get(membership::preview)
                .post(membership::change)
                .layer(axum::Extension(Transition::Suspend)),
        )
        .route(
            "/v1/tenants/{tenant_id}/members/{user_id}/reinstatement",
            get(membership::preview)
                .post(membership::change)
                .layer(axum::Extension(Transition::Reinstate)),
        )
        .route(
            "/v1/tenants/{tenant_id}/companies",
            get(resources::companies).post(resources::write::new_company),
        )
        .route(
            "/v1/companies/{company_id}",
            get(resources::company).patch(resources::write::company),
        )
        .route(
            "/v1/companies/{company_id}/projects",
            get(resources::projects).post(resources::write::new_project),
        )
        .route(
            "/v1/projects/{project_id}",
            get(resources::project).patch(resources::write::project),
        )
        .route(
            "/v1/tenants/{tenant_id}/invitations",
            get(resources::invitations::list).post(resources::invitations::create),
        )
        .route(
            "/v1/tenants/{tenant_id}/invitations/{invitation_id}/revoke",
            axum::routing::post(resources::invitations::revoke),
        )
        .route(
            "/v1/invitations/redeem",
            axum::routing::post(resources::invitations::redeem),
        )
        .route(
            "/v1/companies/{company_id}/departments",
            get(catalog::read)
                .layer(axum::Extension(View::Departments))
                .merge(
                    axum::routing::post(catalog::write::create)
                        .layer(axum::Extension(Kind::Department)),
                ),
        )
        .route(
            "/v1/companies/{company_id}/products",
            get(catalog::read)
                .layer(axum::Extension(View::Products))
                .merge(
                    axum::routing::post(catalog::write::create)
                        .layer(axum::Extension(Kind::Product)),
                ),
        )
        .route(
            "/v1/companies/{company_id}/applications",
            get(catalog::read)
                .layer(axum::Extension(View::Applications))
                .merge(
                    axum::routing::post(catalog::write::create)
                        .layer(axum::Extension(Kind::Application)),
                ),
        )
        .route(
            "/v1/products/{product_id}",
            get(catalog::read).layer(axum::Extension(View::Product)),
        )
        .route(
            "/v1/applications/{application_id}",
            get(catalog::read)
                .layer(axum::Extension(View::Application))
                .merge(
                    axum::routing::patch(catalog::write::patch)
                        .layer(axum::Extension(Kind::Application)),
                ),
        )
        .route(
            "/v1/interfaces/{interface_id}",
            get(catalog::read)
                .layer(axum::Extension(View::Interface))
                .merge(axum::routing::patch(entries::source)),
        )
        .route(
            "/v1/interface-versions/{version_id}",
            get(catalog::read).layer(axum::Extension(View::Version)),
        )
        .route(
            "/v1/departments/{department_id}",
            axum::routing::patch(catalog::write::patch).layer(axum::Extension(Kind::Department)),
        )
        .route(
            "/v1/companies/{company_id}/catalog/search",
            get(catalog::read).layer(axum::Extension(View::Search)),
        )
        .route(
            "/v1/applications/{application_id}/interfaces",
            axum::routing::post(entries::create).layer(axum::Extension(Entry::Interface)),
        )
        .route(
            "/v1/applications/{application_id}/repositories",
            axum::routing::post(entries::create).layer(axum::Extension(Entry::Repository)),
        )
        .route(
            "/v1/applications/{application_id}/data-assets",
            axum::routing::post(entries::create).layer(axum::Extension(Entry::Asset)),
        )
        .route(
            "/v1/applications/{application_id}/dependencies",
            axum::routing::post(catalog::dependencies::create),
        )
        .route(
            "/v1/companies/{company_id}/secrets",
            get(resources::secrets::list),
        )
        .route(
            "/v1/companies/{company_id}/secrets/{name}",
            axum::routing::put(resources::secrets::change).delete(resources::secrets::change),
        )
        .route(
            "/v1/repositories/{repository_id}/test-profile",
            get(resources::profiles::read).put(resources::profiles::update),
        )
        .route(
            "/v1/applications/{application_id}/release-policy",
            get(resources::release_policy::read).put(resources::release_policy::update),
        )
        .route(
            "/v1/repositories/{repository_id}/merge-policy",
            get(resources::merge_policy::read).put(resources::merge_policy::update),
        )
        .merge(resources::required_checks::router())
        .route(
            "/v1/baseline-checks/{check_id}",
            get(resources::baselines::detail),
        )
        .merge(resources::objectives::router())
        .merge(resources::operations::router())
        .merge(resources::outcomes::router())
        .merge(resources::cancellation::router())
        .merge(resources::file_starts::router())
        .merge(resources::contract_evidence::router())
        .merge(resources::lifecycle::router())
        .merge(resources::portfolio::router())
        .merge(resources::capabilities::router())
        .route(
            "/v1/tasks/{task_id}/baseline-check",
            get(resources::baselines::preview),
        )
        .route(
            "/v1/tasks/{task_id}/baseline-checks",
            axum::routing::post(resources::baselines::submit),
        )
        .route(
            "/v1/tasks/{task_id}/baseline-checks/{check_id}/recover",
            axum::routing::post(resources::baselines::recover),
        )
        .merge(resources::readiness::router())
        .merge(resources::approvals::router())
        .merge(resources::agent_runs::router())
        .merge(resources::cowork::roster::router())
        .merge(resources::admission::router())
        .merge(resources::incidents::router())
        .merge(resources::runtime_config::router())
        .merge(resources::assistant_settings::router())
        .merge(resources::assistant_proposals::router())
        .merge(resources::model_capabilities::router())
        .merge(resources::model_keys::router())
        .merge(resources::mcp_intake::router())
        .merge(resources::skills::router())
        .merge(resources::task_dependencies::router())
        .merge(resources::tasks::router())
        .merge(resources::plans::router())
        .merge(resources::trackers::router())
        .route(
            "/v1/applications/{application_id}/service-credentials",
            get(resources::service_credentials::list)
                .post(resources::service_credentials::issue_credential),
        )
        .route(
            "/v1/service-credentials/{credential_id}/revoke",
            axum::routing::post(resources::service_credentials::revoke),
        )
        .route(
            "/v1/access-grants",
            axum::routing::post(resources::grants::request),
        )
        .route(
            "/v1/applications/{application_id}/access-grants",
            get(resources::grants::list),
        )
        .route(
            "/v1/access-grants/{grant_id}/decision",
            axum::routing::post(resources::grants::decide),
        )
        .route(
            "/v1/access-grants/{grant_id}/revoke",
            axum::routing::post(resources::grants::revoke),
        )
        .merge(resources::releases::router())
        .merge(resources::search::router())
        .merge(resources::knowledge::router())
        .merge(resources::assets::router())
        .merge(resources::review_questions::router())
        .merge(resources::task_coordinator::router())
        .merge(resources::company_admission::router())
        .merge(resources::runtime_exposure::router())
        .merge(resources::run_reviews::router())
        .merge(resources::run_mandates::router())
        .merge(resources::monitor::router())
        .merge(resources::project_insights::router())
        .merge(resources::changes::router())
        .merge(resources::cowork::router())
        .merge(resources::sessions::router())
        .merge(resources::requirements::router())
        .merge(resources::design_systems::router())
        .merge(resources::briefs::router())
        .merge(resources::blueprints::router())
        .merge(resources::impact::router())
        .merge(resources::reconciliation::router())
        .merge(resources::merge_mode::router())
        .merge(resources::pool::router())
        .merge(resources::cli_inventory::router())
        .merge(resources::harness_certification::router())
        .merge(resources::acp_registration::router())
        .merge(resources::gateway_pairing::router())
        .merge(resources::folder_grants::router())
        .merge(resources::file_batches::router())
        .merge(resources::git_changes::router())
        .merge(resources::team_mail::router())
        .merge(resources::team_assignments::router())
        .merge(resources::team_seats::router())
        .merge(resources::comparison_groups::router())
        .merge(resources::folder_intake::router())
        .merge(resources::artifact_derivatives::router())
        .merge(resources::routines::router())
        .merge(resources::channels::bindings::router())
        .merge(resources::channels::pairing::router())
        .merge(resources::channels::adapters::router())
        .merge(resources::feedback::router())
        .merge(resources::artifact_edits::router())
        .merge(resources::artifact_workbench::router())
        .merge(resources::artifact_production::router())
        .merge(resources::notifications::router())
        .merge(resources::subscriptions::router())
        .merge(resources::connections::router())
        .merge(resources::credential_broker::router())
        .merge(resources::web_retrieval::router())
        .merge(resources::browser_sessions::router())
        .merge(resources::repositories::router())
        .route(
            "/v1/artifacts/{artifact_id}",
            get(resources::artifacts::read),
        )
        .route(
            "/v1/agent-runs/{run_id}/brief",
            resources::runs::review(resources::runs::ReviewView::Brief),
        )
        .route(
            "/v1/agent-runs/{run_id}/review-feedback",
            resources::runs::review(resources::runs::ReviewView::Feedback),
        )
        .route("/v1/agent-runs/{run_id}/files", get(resources::runs::files))
        .route(
            "/v1/agent-runs/{run_id}/publication-checks/{check_id}/task-evidence",
            axum::routing::post(resources::runs::publication::attach),
        )
        .route(
            "/v1/agent-runs/{run_id}/publication-checks",
            get(resources::runs::publication::list).post(resources::runs::publication::check),
        )
        .route(
            "/v1/agent-runs/{run_id}/files/compare",
            get(resources::runs::compare),
        )
        .route(
            "/v1/agent-runs/{run_id}/events",
            get(resources::runs::events),
        )
        .route(
            "/v1/agent-runs/{run_id}/evidence",
            get(resources::runs::evidence),
        )
        .route(
            "/v1/agent-runs/{run_id}/lease-attempts",
            get(resources::runs::attempts),
        )
        .route(
            "/v1/agent-runs/{run_id}/pool-timeline",
            get(resources::runs::pool_timeline),
        )
        .route("/v1/agent-runs/{run_id}/trace", get(resources::runs::trace))
        .fallback(http::missing)
        .method_not_allowed_fallback(http::missing)
        .layer(middleware::from_fn(management::label));
    let origins: Vec<String> = env::var("CORS_ORIGINS")
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    let router = if origins.is_empty() {
        router
    } else {
        router.layer(middleware::from_fn_with_state(
            Arc::new(origins),
            request::cors,
        ))
    };
    let router = router
        .layer(middleware::from_fn(request::json))
        .layer(middleware::from_fn(http::headers))
        .layer(middleware::from_fn_with_state(
            state.metrics.clone(),
            management::observe,
        ))
        .with_state(state.clone());
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    let mgmt_port: u16 = env::var("MGMT_PORT")
        .unwrap_or_else(|_| "4001".into())
        .parse()?;
    let mgmt = TcpListener::bind(("127.0.0.1", mgmt_port)).await?;
    let renderer = state.renderer.clone();
    let jobs = jobs::Jobs::start(&state)?;
    let ops = Router::new().fallback(management::serve).with_state(state);
    println!(
        "listening on {}\nmanagement on {}",
        listener.local_addr()?,
        mgmt.local_addr()?
    );
    let served = tokio::try_join!(
        async {
            axum::serve(
                listener,
                router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .with_graceful_shutdown(shutdown())
            .await
        },
        async {
            axum::serve(mgmt, ops)
                .with_graceful_shutdown(shutdown())
                .await
        }
    );
    jobs.stop().await;
    renderer.close().await;
    db.close().await;
    served?;
    Ok(())
}
