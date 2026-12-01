//! The database commits every reservation before a model request is sent. Unknown delivery
//! keeps the hold and known refusal releases it. Each provider receipt settles one attempt.
use super::{RunActivities, Tx, rejected};
use aicos_api_core::envelope::WorkEnvelope;
use ring::digest::{SHA256, digest};
use serde_json::Value;
use temporalio_sdk::activities::ActivityError;

#[derive(Clone, Copy, Default)]
pub struct Pricing {
    pub prompt: i64,
    pub completion: i64,
}
impl Pricing {
    pub fn from_endpoint(endpoint: &Value) -> Self {
        Self {
            prompt: integer(&endpoint["pricing"]["promptPer1kMicros"]),
            completion: integer(&endpoint["pricing"]["completionPer1kMicros"]),
        }
    }
    pub fn priced(self) -> bool {
        self.prompt > 0 || self.completion > 0
    }
}
pub struct Call {
    pub key: String,
    pub step: String,
    pub attempt: i32,
    pub route: String,
    pub version: Option<i32>,
    pub pricing: Pricing,
}
pub struct Bound<'a> {
    pub body: &'a str,
    pub messages: usize,
    pub tools: usize,
    pub output: i64,
}
pub fn integer(v: &Value) -> i64 {
    v.as_i64()
        .or_else(|| v.as_str()?.parse().ok())
        .unwrap_or_default()
}
pub fn clipped(s: &str, n: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(n).collect::<Vec<_>>())
}

pub async fn reserve(
    host: &RunActivities,
    scope: &WorkEnvelope,
    call: &Call,
    bound: Option<Bound<'_>>,
    pool: bool,
) -> Result<Value, ActivityError> {
    let mut tx = host.transaction(scope).await?;
    let prompt = bound.as_ref().map(|b| {
        aicos_models::spend::input_ceiling(b.body.len(), b.messages as f64, b.tools as f64) as i64
    });
    let digest = bound
        .as_ref()
        .map(|b| hex::encode(digest(&SHA256, b.body.as_bytes())));
    let out =
        sqlx::query_scalar("SELECT auth.model_spend_reserve($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)")
            .bind(&call.key)
            .bind(&call.step)
            .bind(call.attempt)
            .bind(&call.route)
            .bind(call.version)
            .bind(call.pricing.prompt)
            .bind(call.pricing.completion)
            .bind(prompt.filter(|_| call.pricing.priced()))
            .bind(bound.map(|b| b.output).filter(|_| call.pricing.priced()))
            .bind(digest)
            .bind(pool)
            .fetch_one(&mut *tx)
            .await
            .map_err(fence)?;
    tx.commit().await.map_err(fence)?;
    Ok(out)
}
fn fence(e: sqlx::Error) -> ActivityError {
    if let Some(err) = e.as_database_error() {
        for (code, t) in [
            ("run_cancel_requested", "RunCancelRequested"),
            ("run_deadline_passed", "RunDeadlinePassed"),
            ("run_effect_refused", "RunEffectRefused"),
            ("plan_generation_stopped", "PlanGenerationStopped"),
        ] {
            if let Some(start) = err.message().find(code) {
                return rejected(
                    t,
                    clipped(
                        err.message()[start..].lines().next().unwrap_or_default(),
                        500,
                    ),
                );
            }
        }
    }
    e.into()
}
fn usd(v: i64) -> String {
    let abs = v.unsigned_abs();
    let fraction = format!("{:06}", abs % 1_000_000);
    let fraction = fraction.trim_end_matches('0');
    format!(
        "{}${}{}{}",
        if v < 0 { "-" } else { "" },
        abs / 1_000_000,
        if fraction.is_empty() { "" } else { "." },
        fraction
    )
}
pub fn refusal(r: &Value, route: &str) -> (&'static str, String) {
    let num = |k: &str| integer(&r[k]);
    let usd_k = |k: &str| usd(num(k));
    let run = r["binding"] == "run";
    match r["outcome"].as_str().unwrap_or_default() {
        "limit_exceeded" => (
            "ProjectSpendLimitExceeded",
            format!(
                "project_spend_limit_exceeded: the next call on {route} needs up to {}, but the project's {} limit of {} has {} left (settled {}, held {}); no call was made",
                usd_k("reservedMicros"),
                r["month"].as_str().unwrap_or("undefined"),
                usd_k("limitMicros"),
                usd((num("limitMicros") - num("settledMicros") - num("heldMicros")).max(0)),
                usd_k("settledMicros"),
                usd_k("heldMicros")
            ),
        ),
        "run_budget_exceeded" => (
            "ProjectSpendLimitExceeded",
            format!(
                "project_spend_limit_exceeded: the next call on {route} needs up to {}, more than the {} left of this run's cost budget of {} ({} settled or held by its earlier calls); no call was made",
                usd_k("reservedMicros"),
                usd((num("runMaxMicros") - num("runUsedMicros")).max(0)),
                usd_k("runMaxMicros"),
                usd_k("runUsedMicros")
            ),
        ),
        "unbounded" => (
            "ModelCostUnbounded",
            format!(
                "model_cost_unbounded: {route} is a paid route whose usage cannot be bounded before the call, {}; no call was made",
                if run {
                    "so this run's cost budget cannot be enforced before sending"
                } else {
                    "and the project has a hard spend limit"
                }
            ),
        ),
        "pool_paid_capped" => (
            "ModelCostUnbounded",
            format!(
                "model_cost_unbounded: {route} is a paid route on a private worker pool{}; no call was made",
                if run {
                    "; pool jobs may run more than once, so this run's cost budget cannot be enforced before sending"
                } else {
                    ", which a project with a hard spend limit cannot use (pool jobs may run more than once)"
                }
            ),
        ),
        "tariff_disabled" => (
            "ModelCostUnbounded",
            format!(
                "model_cost_unbounded: an earlier call on {route} used more than its authorized bound at this price, so the route is disabled for budgeted work until its endpoint changes; no call was made"
            ),
        ),
        "no_run" => (
            "SpendAuthorizationRefused",
            "the run is no longer in progress; no call was made".into(),
        ),
        _ => (
            "SpendAuthorizationRefused",
            "this call attempt was already authorized and may have been sent; it is not sent again"
                .into(),
        ),
    }
}
async fn record(tx: &mut Tx, key: &str, id: Option<&str>) -> Result<(), sqlx::Error> {
    if let Some(id) = id.filter(|s| aicos_models::receipt::valid_id(s)) {
        sqlx::query("SELECT auth.model_spend_record_response($1,$2)")
            .bind(key)
            .bind(id)
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}
pub async fn settle(
    host: &RunActivities,
    scope: &WorkEnvelope,
    key: &str,
    usage: &Value,
) -> Result<Value, ActivityError> {
    let mut tx = host.transaction(scope).await?;
    record(&mut tx, key, usage["providerResponseId"].as_str()).await?;
    let value = sqlx::query_scalar("SELECT auth.model_spend_settle($1,$2,$3)")
        .bind(key)
        .bind(integer(&usage["promptTokens"]))
        .bind(integer(&usage["completionTokens"]))
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(value)
}
pub async fn release(
    host: &RunActivities,
    scope: &WorkEnvelope,
    key: &str,
    note: &str,
) -> Result<(), ActivityError> {
    let mut tx = host.transaction(scope).await?;
    sqlx::query("SELECT auth.model_spend_release($1,$2)")
        .bind(key)
        .bind(clipped(note, 500))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}
pub async fn ambiguous(
    host: &RunActivities,
    scope: &WorkEnvelope,
    key: &str,
    note: &str,
    id: Option<&str>,
) -> Result<(), ActivityError> {
    let mut tx = host.transaction(scope).await?;
    record(&mut tx, key, id).await?;
    sqlx::query("SELECT auth.model_spend_mark_ambiguous($1,$2)")
        .bind(key)
        .bind(clipped(note, 500))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// Send the exact bytes reserved by the ledger. A settlement error leaves the durable hold
/// available to finish/receipt reconciliation. Never repeat a possibly delivered request.
pub enum ChatError {
    Refused(&'static str, String),
    Provider(aicos_worker_execution::model::ModelFailure),
    Activity(ActivityError),
}
impl From<ActivityError> for ChatError {
    fn from(value: ActivityError) -> Self {
        Self::Activity(value)
    }
}
pub struct ChatRequest<'a> {
    pub adapter: &'a aicos_worker_execution::model::ModelRoute,
    pub messages: &'a Value,
    pub tools: &'a Value,
    pub allowance: u64,
    pub timeout: std::time::Duration,
}
pub async fn authorized_chat(
    host: &RunActivities,
    scope: &WorkEnvelope,
    http: &reqwest::Client,
    mut call: Call,
    request: ChatRequest<'_>,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<(Value, i64), ChatError> {
    let ChatRequest {
        adapter,
        messages,
        tools,
        allowance,
        timeout,
    } = request;
    let body = adapter
        .body(messages, tools, Some(allowance))
        .map_err(ChatError::Provider)?;
    let bound = || Bound {
        body: &body,
        messages: messages.as_array().map_or(0, Vec::len),
        tools: tools.as_array().map_or(0, Vec::len),
        output: allowance as i64,
    };
    let mut reservation = reserve(host, scope, &call, Some(bound()), false).await?;
    if reservation["outcome"] == "reserved"
        && reservation["month"].as_str()
            != Some(chrono::Utc::now().format("%Y-%m").to_string().as_str())
    {
        release(
            host,
            scope,
            &call.key,
            "not sent before the UTC month ended; authorized again",
        )
        .await?;
        call.key.push_str(":m");
        reservation = reserve(host, scope, &call, Some(bound()), false).await?;
    }
    if reservation["outcome"] != "reserved" {
        let (kind, message) = refusal(&reservation, &call.route);
        return Err(ChatError::Refused(kind, message));
    }
    let response = match adapter.chat(http, body, timeout, cancel).await {
        Ok(res) => res,
        Err(err) => {
            let outcome = if err.delivery == "unknown" {
                ambiguous(
                    host,
                    scope,
                    &call.key,
                    &format!("may have been billed: {}", err.message),
                    err.response_id.as_deref(),
                )
                .await
            } else {
                release(
                    host,
                    scope,
                    &call.key,
                    &format!("{}: {}", err.delivery, err.message),
                )
                .await
            };
            if outcome.is_err() {
                eprintln!("Failed to record model delivery for run {}", scope.run_id);
            }
            return Err(ChatError::Provider(err));
        }
    };
    let mut cost = aicos_models::spend::call_cost(
        integer(&response["promptTokens"]) as f64,
        integer(&response["completionTokens"]) as f64,
        call.pricing.prompt as f64,
        call.pricing.completion as f64,
    ) as i64;
    match settle(host, scope, &call.key, &response).await {
        Ok(value)
            if matches!(
                value["outcome"].as_str(),
                Some("settled" | "already_settled")
            ) =>
        {
            cost = integer(&value["settledMicros"]);
            if value["exceededBound"] == true {
                eprintln!(
                    "Model usage exceeded its authorized bound for run {}",
                    scope.run_id
                );
            }
        }
        Err(_) => eprintln!("Failed to record model settlement for run {}", scope.run_id),
        _ => (),
    }
    Ok((response, cost))
}
