use super::{
    RunActivities, Tx, credentials, rejected,
    spend::{self, Call, ChatError, ChatRequest, Pricing, clipped, integer},
    workspace::{emit, run, s, seq},
};
use aicos_api_core::envelope::WorkEnvelope;
use aicos_worker_execution::model::ModelRoute;
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use temporalio_common::error::ApplicationFailure;
use temporalio_sdk::activities::{ActivityContext, ActivityError};
use tokio_util::sync::CancellationToken;

pub fn queue(workflow_queue: &str) -> String {
    format!("{workflow_queue}-model-activities-v1")
}

pub(super) struct Target {
    pub adapter: ModelRoute,
    pub pricing: Pricing,
    pub version: Option<i32>,
    /// The endpoint's key group (ADR-0225 item 7); `None` keeps the single credential path.
    pub keys: Option<super::key_rotation::KeyGroup>,
}
pub(super) fn routes(run: &Value) -> Vec<String> {
    let routes = run["model_routes"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    if routes.is_empty() {
        vec![format!(
            "{}:{}",
            s(run, "model_provider"),
            s(run, "model_id")
        )]
    } else {
        routes
    }
}
pub(super) fn allowance(run: &Value, usage: &Value) -> u64 {
    aicos_models::spend::allowance(
        integer(&run["limits"]["maxTotalTokens"]) as f64,
        [&run["usage"], usage].map(|u| {
            (
                integer(&u["promptTokens"]) as f64,
                integer(&u["completionTokens"]) as f64,
            )
        }),
    ) as u64
}
pub(super) fn enforce_start(run: &Value) -> Result<Option<DateTime<Utc>>, ActivityError> {
    if !run["cancel_requested_at"].is_null() {
        return Err(rejected(
            "RunCancelRequested",
            "run_cancel_requested: cancellation of this run was requested; no further effect is authorized",
        ));
    }
    let deadline = run["deadline_at"]
        .as_str()
        .map(DateTime::parse_from_rfc3339)
        .transpose()?
        .map(|d| d.to_utc());
    if let Some(d) = deadline
        && d <= Utc::now()
    {
        return Err(expired(d));
    }
    Ok(deadline)
}
fn expired(d: DateTime<Utc>) -> ActivityError {
    rejected(
        "RunDeadlinePassed",
        format!(
            "run_deadline_passed: the run's time limit ended at {}; no further effect is authorized",
            d.to_rfc3339_opts(SecondsFormat::Millis, true)
        ),
    )
}
pub(super) fn window(w: &Value) -> Value {
    let n = |f: &str| {
        w[f].as_i64()
            .filter(|n| (0..=9_007_199_254_740_991).contains(n))
            .unwrap_or(0)
    };
    json!({"messagesSent":n("messages"),"messagesTotal":n("fullMessages"),"bytesSent":n("bytes"),"bytesTotal":n("fullBytes"),"bytesOmitted":(n("fullBytes")-n("bytes")).max(0),"shortenedTurns":n("shortenedTurns"),"omittedTurns":n("omittedTurns"),"limitBytes":524288})
}
impl RunActivities {
    pub(super) async fn model_target(
        &self,
        tx: &mut Tx,
        scope: &WorkEnvelope,
        company: &str,
        route: &str,
    ) -> Result<Target, ActivityError> {
        let endpoint = credentials::endpoint(tx, company, route).await?;
        let fail = |msg: String| {
            rejected(
                "ModelRouteUnavailable",
                format!("model route {route} is unavailable: {msg}"),
            )
        };
        let keys = super::key_rotation::load(tx, company, route).await?;
        // An endpoint with a key group resolves each reference per attempt instead.
        let credential = if keys.is_some() {
            None
        } else if let Some(reference) = endpoint["credentialRef"].as_str().filter(|s| !s.is_empty())
        {
            Some(
                credentials::resolve(self, tx, scope, company, reference)
                    .await?
                    .map_err(fail)?,
            )
        } else {
            None
        };
        let adapter = aicos_worker_execution::model::route(
            route,
            &endpoint,
            &self.ollama,
            self.loopback_models,
            credential,
        )
        .map_err(fail)?;
        Ok(Target {
            adapter,
            pricing: Pricing::from_endpoint(&endpoint),
            version: endpoint["version"].as_i64().and_then(|v| v.try_into().ok()),
            keys,
        })
    }
    pub(super) async fn model_event(
        &self,
        scope: &WorkEnvelope,
        company: &str,
        seq: i32,
        kind: &str,
        payload: &Value,
    ) -> Result<(), ActivityError> {
        let mut tx = self.transaction(scope).await?;
        emit(&mut tx, scope, company, seq, kind, payload).await?;
        tx.commit().await?;
        Ok(())
    }
    pub(super) async fn call_stat(
        &self,
        scope: &WorkEnvelope,
        company: &str,
        route: &str,
        elapsed: Duration,
        cost: i64,
        error: Option<&str>,
    ) {
        let result=async {
            let mut tx=self.transaction(scope).await?;
            sqlx::query("INSERT INTO model_call_stats(tenant_id,company_id,run_id,route,ok,latency_ms,cost_micros,error) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7,$8)")
               .bind(&scope.tenant_id).bind(company).bind(&scope.run_id).bind(route).bind(error.is_none()).bind(elapsed.as_millis().min(i32::MAX as u128) as i32).bind(cost).bind(error.map(|m|clipped(m,200))).execute(&mut *tx).await?;
            tx.commit().await
        }.await;
        if let Err(e) = result {
            eprintln!("could not record model route statistics: {e}");
        }
    }
}
fn failure(e: ChatError) -> ActivityError {
    match e {
        ChatError::Activity(a) => a,
        ChatError::Refused(k, m) => rejected(k, m),
        ChatError::Provider(p) if !p.transient => rejected("PermanentModelError", p.message),
        ChatError::Provider(p) => ActivityError::application(
            ApplicationFailure::builder(p.message)
                .type_name("ModelError".into())
                .build(),
        ),
    }
}
fn reason(e: &ChatError) -> String {
    match e {
        ChatError::Activity(ActivityError::Application(a)) => a.to_string(),
        ChatError::Activity(_) => "model call failed".into(),
        ChatError::Provider(p) => p.message.clone(),
        ChatError::Refused(_, m) => m.clone(),
    }
}

struct Step<'a> {
    host: &'a RunActivities,
    scope: &'a WorkEnvelope,
    company: &'a str,
    input: &'a Value,
    ctx: &'a ActivityContext,
    seq: i32,
    allowance: u64,
    deadline: Option<DateTime<Utc>>,
}
impl Step<'_> {
    async fn attempt(
        &self,
        route: &str,
        target: &Target,
        number: i32,
    ) -> Result<(Value, i64), ChatError> {
        let timeout = match self.deadline {
            Some(d) => {
                let remaining = (d - Utc::now()).num_milliseconds();
                if remaining <= 0 {
                    return Err(ChatError::Activity(expired(d)));
                }
                self.host
                    .model_timeout
                    .min(Duration::from_millis(remaining as u64))
            }
            None => self.host.model_timeout,
        };
        let started = Instant::now();
        let attempt = self.ctx.info().attempt as i32;
        let call = Call {
            key: format!("{}:{attempt}:{number}", self.seq),
            step: self.seq.to_string(),
            attempt,
            route: route.into(),
            version: target.version,
            pricing: target.pricing,
        };
        let request = ChatRequest {
            adapter: &target.adapter,
            messages: &self.input["messages"],
            tools: &self.input["tools"],
            allowance: self.allowance,
            timeout,
            keys: target.keys.as_ref(),
        };
        let cancel = CancellationToken::new();
        let operation = spend::authorized_chat(
            self.host,
            self.scope,
            &self.host.http,
            call,
            request,
            &cancel,
        );
        tokio::pin!(operation);
        let mut beat = tokio::time::interval(Duration::from_secs(5));
        let result = loop {
            tokio::select! {
                r=&mut operation=>break r,
                _=self.ctx.cancelled(), if !cancel.is_cancelled()=>cancel.cancel(),
                _=beat.tick()=>self.ctx.record_heartbeat(()).await.map_err(ActivityError::from)?,
            }
        };
        match &result {
            Ok((_, cost)) => {
                self.host
                    .call_stat(
                        self.scope,
                        self.company,
                        route,
                        started.elapsed(),
                        *cost,
                        None,
                    )
                    .await
            }
            Err(e) if !self.ctx.is_cancelled() && !matches!(e, ChatError::Refused(_, _)) => {
                self.host
                    .call_stat(
                        self.scope,
                        self.company,
                        route,
                        started.elapsed(),
                        0,
                        Some(&reason(e)),
                    )
                    .await
            }
            _ => (),
        }
        result
    }
}
impl RunActivities {
    pub(super) async fn model(
        &self,
        ctx: ActivityContext,
        input: Value,
    ) -> Result<Value, ActivityError> {
        let scope = self.envelope(s(&input, "token"))?;
        let sequence = seq(&input)?;
        let first_slot = sequence + 1 + 2 * (ctx.info().attempt.clamp(1, 3) as i32 - 1);
        let mut tx = self.transaction(&scope).await?;
        let r = run(&mut tx, &scope).await?;
        let deadline = enforce_start(&r)?;
        let company = s(&r, "company_id");
        let routes = routes(&r);
        let mut index = input["routeIndex"]
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .filter(|n| *n < routes.len())
            .unwrap_or_default();
        let first = self
            .model_target(&mut tx, &scope, company, &routes[index])
            .await?;
        let mut requested = first.adapter.adapter();
        let adapter = requested.as_object_mut().unwrap().remove("id").unwrap();
        requested["adapter"] = adapter;
        requested["route"] = json!(routes[index]);
        requested["messages"] = json!(input["messages"].as_array().map_or(0, Vec::len));
        if let Some(w) = input.get("window") {
            requested["window"] = window(w);
        }
        emit(
            &mut tx,
            &scope,
            company,
            sequence,
            "MODEL_REQUESTED",
            &requested,
        )
        .await?;
        tx.commit().await?;
        let step = Step {
            host: self,
            scope: &scope,
            company,
            input: &input,
            ctx: &ctx,
            seq: sequence,
            allowance: allowance(&r, &input["usage"]),
            deadline,
        };
        let (mut response, cost) = match step.attempt(&routes[index], &first, 1).await {
            Ok(out) => out,
            Err(e) => {
                if ctx.is_cancelled() {
                    return Err(ActivityError::cancelled());
                }
                let mut payload = json!({"route":routes[index],"error":reason(&e)});
                if !matches!(&e,ChatError::Provider(p) if p.transient) {
                    self.model_event(&scope, company, first_slot, "MODEL_FAILED", &payload)
                        .await?;
                    return Err(failure(e));
                }
                if let Some(d) = deadline
                    && d <= Utc::now()
                {
                    payload["fallback"] = json!("the run's time limit ended");
                    self.model_event(&scope, company, first_slot, "MODEL_FAILED", &payload)
                        .await?;
                    return Err(expired(d));
                }
                let mut tx = self.transaction(&scope).await?;
                let allowed=sqlx::query_scalar::<_,Vec<String>>("SELECT allowed_model_routes FROM execution_policies WHERE company_id=$1::text::uuid")
                   .bind(company).fetch_optional(&mut *tx).await?.unwrap_or_else(||vec!["ollama:qwen3:4b".into()]);
                let next = routes.get(index + 1);
                if !next.is_some_and(|n| allowed.contains(n)) {
                    payload["fallback"] = json!(next.map_or_else(
                        || "no further route is configured".into(),
                        |n| format!("the next route {n} is not allowed by the execution policy")
                    ));
                    emit(
                        &mut tx,
                        &scope,
                        company,
                        first_slot,
                        "MODEL_FAILED",
                        &payload,
                    )
                    .await?;
                    tx.commit().await?;
                    return Err(failure(e));
                }
                let route = &routes[index + 1];
                let next = match self.model_target(&mut tx, &scope, company, route).await {
                    Ok(t) => t,
                    Err(a) => {
                        let message = match &a {
                            ActivityError::Application(v) => v.to_string(),
                            _ => "model route unavailable".into(),
                        };
                        payload["fallback"] =
                            json!(format!("the next route {route} cannot be used: {message}"));
                        emit(
                            &mut tx,
                            &scope,
                            company,
                            first_slot,
                            "MODEL_FAILED",
                            &payload,
                        )
                        .await?;
                        tx.commit().await?;
                        return Err(a);
                    }
                };
                emit(
                    &mut tx,
                    &scope,
                    company,
                    first_slot,
                    "MODEL_FALLBACK",
                    &json!({"from":routes[index],"to":route,"reason":reason(&e)}),
                )
                .await?;
                tx.commit().await?;
                index += 1;
                match step.attempt(route, &next, 2).await {
                    Ok(out) => out,
                    Err(e) => {
                        if ctx.is_cancelled() {
                            return Err(ActivityError::cancelled());
                        }
                        self.model_event(
                            &scope,
                            company,
                            first_slot + 1,
                            "MODEL_FAILED",
                            &json!({"route":route,"error":reason(&e)}),
                        )
                        .await?;
                        return Err(failure(e));
                    }
                }
            }
        };
        let content = s(&response, "content");
        let mut preview = clipped(content, 500);
        if content.encode_utf16().count() > 500 {
            preview.push('…');
        }
        let calls = response["toolCalls"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|c| clipped(s(c, "name"), 64))
            .collect::<Vec<_>>();
        let mut event = json!({"route":routes[index],"promptTokens":response["promptTokens"],"completionTokens":response["completionTokens"],"costMicros":cost,"durationMs":response["durationMs"],"toolCalls":calls,"contentPreview":preview});
        if response["usageReported"] == false {
            event["usageReported"] = json!(false);
        }
        if response["finishReason"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
        {
            event["finishReason"] = response["finishReason"].clone();
        }
        let mut usage = input["usage"].clone();
        for (f, d) in [
            ("steps", 1),
            ("promptTokens", integer(&response["promptTokens"])),
            ("completionTokens", integer(&response["completionTokens"])),
            ("costMicros", cost),
        ] {
            usage[f] = json!(integer(&usage[f]) + d);
        }
        let mut tx = self.transaction(&scope).await?;
        emit(
            &mut tx,
            &scope,
            company,
            sequence + 7,
            "MODEL_COMPLETED",
            &event,
        )
        .await?;
        sqlx::query("UPDATE agent_runs SET usage=$2 WHERE id=$1::text::uuid AND state='running'")
            .bind(&scope.run_id)
            .bind(usage)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        response["routeIndex"] = json!(index);
        response["costMicros"] = json!(cost);
        Ok(response)
    }
}
