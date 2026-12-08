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
    let out = reserve_in(&mut tx, call, bound, pool).await?;
    tx.commit().await.map_err(fence)?;
    Ok(out)
}
/// `auth.model_spend_reserve` inside the caller's transaction (committed by the caller).
pub async fn reserve_in(
    tx: &mut Tx,
    call: &Call,
    bound: Option<Bound<'_>>,
    pool: bool,
) -> Result<Value, ActivityError> {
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
            .fetch_one(&mut **tx)
            .await
            .map_err(fence)?;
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
    /// The endpoint's key group, when it has one: the call rotates through its references
    /// (ADR-0225 item 7) instead of using the adapter's single credential.
    pub keys: Option<&'a super::key_rotation::KeyGroup>,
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
        keys,
    } = request;
    if let Some(group) = keys {
        let sent = Sent {
            adapter,
            messages,
            tools,
            allowance,
            timeout,
        };
        return rotating_chat(host, scope, http, call, sent, group, cancel).await;
    }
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
    send(host, scope, http, &call, adapter, body, timeout, cancel).await
}

/// Send the reserved bytes once and settle, release or keep the hold of `call.key`.
#[allow(clippy::too_many_arguments)]
async fn send(
    host: &RunActivities,
    scope: &WorkEnvelope,
    http: &reqwest::Client,
    call: &Call,
    adapter: &aicos_worker_execution::model::ModelRoute,
    body: String,
    timeout: std::time::Duration,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<(Value, i64), ChatError> {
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

struct Sent<'a> {
    adapter: &'a aicos_worker_execution::model::ModelRoute,
    messages: &'a Value,
    tools: &'a Value,
    allowance: u64,
    timeout: std::time::Duration,
}

fn unavailable(transient: bool, message: String) -> ChatError {
    ChatError::Provider(aicos_worker_execution::model::ModelFailure {
        message,
        transient,
        delivery: "not_sent",
        response_id: None,
        status: None,
        retry_after: None,
    })
}

/// A call through an endpoint's key group (ADR-0225 item 7). Each reference is reserved under its
/// own ledger key `<call.key>:r<n>` with the same bound, and its attempt is claimed in the same
/// transaction, before transmission. Only a definitive 401/403/404/429 releases that reservation
/// and tries the next reference; at most one reservation of the call is held at a time, so the
/// call never holds more than its original bound. An ambiguous outcome keeps its hold and stops.
async fn rotating_chat(
    host: &RunActivities,
    scope: &WorkEnvelope,
    http: &reqwest::Client,
    call: Call,
    sent: Sent<'_>,
    group: &super::key_rotation::KeyGroup,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<(Value, i64), ChatError> {
    use super::key_rotation as keys;
    use aicos_models::key_group::Disposition;
    if group.references.is_empty() {
        return Err(unavailable(
            group.any_enabled,
            if group.any_enabled {
                "every key of this endpoint's key group is rate-limited; no call was made".into()
            } else {
                "every key of this endpoint's key group is disabled; no call was made".into()
            },
        ));
    }
    let body = sent
        .adapter
        .body(sent.messages, sent.tools, Some(sent.allowance))
        .map_err(ChatError::Provider)?;
    let bound = || Bound {
        body: &body,
        messages: sent.messages.as_array().map_or(0, Vec::len),
        tools: sent.tools.as_array().map_or(0, Vec::len),
        output: sent.allowance as i64,
    };
    let mut last: Option<ChatError> = None;
    for (i, reference) in group.references.iter().enumerate() {
        let sequence = i as i16 + 1;
        let resolved =
            keys::resolve(host, scope, &group.company, &reference.credential_ref).await?;
        let (secret, revision) = match resolved {
            Ok(v) => v,
            Err(reason) => {
                keys::refused(
                    host,
                    scope,
                    group,
                    &call.route,
                    &call.key,
                    sequence,
                    reference,
                )
                .await?;
                last = Some(unavailable(
                    false,
                    format!(
                        "key {} of this endpoint's key group could not be used: {reason}",
                        reference.credential_ref
                    ),
                ));
                continue;
            }
        };
        let adapter = keys::with_credential(sent.adapter, secret);
        let attempt = Call {
            key: format!("{}:r{sequence}", call.key),
            step: call.step.clone(),
            attempt: call.attempt,
            route: call.route.clone(),
            version: call.version,
            pricing: call.pricing,
        };
        // Reserve and claim together; a reservation dated in a UTC month that has already ended
        // is rolled back (never committed, never sent) and authorized again.
        let mut claimed = None;
        for _ in 0..2 {
            let mut tx = host.transaction(scope).await.map_err(ActivityError::from)?;
            let r = reserve_in(&mut tx, &attempt, Some(bound()), false).await?;
            if r["outcome"] != "reserved" {
                tx.commit().await.map_err(fence)?;
                let (kind, message) = refusal(&r, &call.route);
                return Err(ChatError::Refused(kind, message));
            }
            let month = chrono::Utc::now().format("%Y-%m").to_string();
            if r["month"].as_str() != Some(month.as_str()) {
                tx.rollback().await.map_err(ActivityError::from)?;
                continue;
            }
            let claim = keys::Claim {
                group,
                route: &call.route,
                call_key: &call.key,
                sequence,
                reference,
                credential_revision: revision,
                ledger_key: &attempt.key,
            };
            let id = keys::claim(&mut tx, scope, claim).await?;
            tx.commit().await.map_err(fence)?;
            claimed = Some(id);
            break;
        }
        let Some(id) = claimed else {
            return Err(ChatError::Refused(
                "SpendAuthorizationRefused",
                "the call could not be authorized within one UTC month; no call was made".into(),
            ));
        };
        let result = send(
            host,
            scope,
            http,
            &attempt,
            &adapter,
            body.clone(),
            sent.timeout,
            cancel,
        )
        .await;
        match result {
            Ok(out) => {
                let done = keys::finish(host, scope, &id, Disposition::Ok, None, "settled", None);
                if done.await.is_err() {
                    eprintln!("Failed to record a key attempt for run {}", scope.run_id);
                }
                return Ok(out);
            }
            Err(ChatError::Provider(e)) => {
                let (disposition, code, reservation, rotate) = keys::outcome(&e);
                let done = keys::finish(
                    host,
                    scope,
                    &id,
                    disposition,
                    Some(code),
                    reservation,
                    Some(&e),
                );
                if done.await.is_err() {
                    eprintln!("Failed to record a key attempt for run {}", scope.run_id);
                }
                let stop = !rotate || cancel.is_cancelled();
                last = Some(ChatError::Provider(e));
                if stop {
                    break;
                }
            }
            // Nothing sent for another reason: the claimed attempt stays as evidence and its
            // hold is closed with the run.
            Err(other) => return Err(other),
        }
    }
    Err(last.unwrap_or_else(|| unavailable(false, "no key of the group was tried".into())))
}
