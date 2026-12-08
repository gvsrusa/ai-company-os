//! The admission scheduler (ADR-0221): leases waiting requests across tenants in rotation (the
//! tenant with the fewest slots in use first, then the oldest request), at most as many as could
//! be admitted now plus every request past its deadline, and decides each one through the same
//! dispatch path as a direct start, under the tenant's service principal.
use super::reservations::Config;
use crate::{App, resources::dispatch};
use anyhow::Context;
use futures_util::{StreamExt, stream};

/// Requests leased per pass, and how long a lease keeps another scheduler away.
const BATCH: i32 = 50;
// A decision releases the lease at once; it only outlives a scheduler that dies mid-pass.
const LEASE_MS: i32 = 30_000;
/// Requests decided concurrently in one pass (each one is a short transaction and a start call).
// ponytail: fixed at 2 so the scheduler never holds most of a small API pool (DATABASE_POOL_MAX=4
// in the benchmark) while requests of other tenants wait for a connection; make it a setting if a
// deployment needs a faster drain.
const PARALLEL: usize = 2;

pub(crate) async fn pass(app: &App) -> anyhow::Result<dispatch::Pass> {
    let key = app
        .work_key
        .as_ref()
        .context("WORKER_ENVELOPE_KEY is required")?;
    let cfg = Config::get();
    let claims: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT tenant_id::text, run_id::text, claim_token::text FROM auth.admission_claim($1,$2,$3,$4)",
    )
    .bind(BATCH)
    .bind(cfg.capacity)
    .bind(cfg.headroom)
    .bind(LEASE_MS)
    .fetch_all(&app.db)
    .await?;
    let dispatcher = dispatch::Dispatcher {
        db: &app.db,
        execution: &app.execution,
        signing_key: key.as_bytes(),
    };
    let outcomes: Vec<_> = stream::iter(claims)
        .map(|(tenant, run, claim)| {
            let dispatcher = &dispatcher;
            async move {
                let outcome = dispatcher.recover(&tenant, &run, &claim).await;
                if outcome.is_err() {
                    eprintln!("Admission of run {run} could not be decided");
                }
                outcome.unwrap_or(dispatch::Delivery::Pending)
            }
        })
        .buffer_unordered(PARALLEL)
        .collect()
        .await;
    let mut pass = dispatch::Pass::default();
    for outcome in outcomes {
        pass.record(outcome);
    }
    Ok(pass)
}
