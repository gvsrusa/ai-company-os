use super::{
    RunActivities, Tx, credentials, model, rejected,
    spend::{self, Call, Pricing, clipped, integer},
    workspace::{emit, run, s, seq},
};
use aicos_api_core::envelope::WorkEnvelope;
use serde_json::{Value, json};
use std::{sync::LazyLock, time::Duration};
use temporalio_sdk::activities::ActivityError;

type Result<T> = std::result::Result<T, ActivityError>;
static OUTCOME: LazyLock<jsonschema::Validator> = LazyLock::new(|| {
    jsonschema::validator_for(
        &serde_json::from_str(include_str!("../../contracts/model.json"))
            .expect("model result contract"),
    )
    .expect("valid model result contract")
});
fn depth(v: &Value) -> usize {
    match v {
        Value::Object(o) => 1 + o.values().map(depth).max().unwrap_or(0),
        Value::Array(a) => 1 + a.iter().map(depth).max().unwrap_or(0),
        _ => 0,
    }
}
fn outcome_valid(v: &Value) -> bool {
    OUTCOME.is_valid(v)
        && v["response"]["toolCalls"]
            .as_array()
            .into_iter()
            .flatten()
            .all(|c| {
                let args = &c["arguments"];
                depth(args) <= 8
                    && aicos_js_json::stringify::ordinary(args).len() <= 65_536
                    && s(c, "id").encode_utf16().count() <= 200
                    && s(c, "name").encode_utf16().count() <= 64
                    && s(c, "invalid").encode_utf16().count() <= 500
            })
        && s(&v["response"], "content").encode_utf16().count() <= 200000
        && s(v, "error").encode_utf16().count() <= 1000
}
pub(super) async fn endpoint(tx: &mut Tx, company: &str, route: &str) -> Result<Value> {
    let Some((alias, _)) = route
        .strip_prefix("openai-compatible:")
        .and_then(|r| r.split_once(':'))
    else {
        return Ok(Value::Null);
    };
    let e = credentials::endpoint(tx, company, route).await?;
    if e.is_null() {
        return Err(rejected(
            "ModelRouteUnavailable",
            format!(
                "model route {route} is unavailable: no model endpoint \"{alias}\" is configured for this company"
            ),
        ));
    }
    if let Some(reference) = e["credentialRef"].as_str() {
        super::workspace::pool_credential(reference)?;
    }
    Ok(
        json!({"alias":e["alias"],"baseUrl":e["baseUrl"],"credentialRef":e["credentialRef"],"pricing":e["pricing"]}),
    )
}
fn too_large(out: &Value, alt: Option<(&str, Value)>, window: &Value) -> Option<Value> {
    let size = |r: &Value, e: &Value| {
        aicos_js_json::stringify::ordinary(&json!({"tenantId":out["tenantId"],"runId":out["runId"],"route":r,"endpoint":e,"messages":[],"tools":[],"maxOutputTokens":out["maxOutputTokens"]})).len() as i64
    };
    let mut base = size(&out["route"], &out["endpoint"]);
    if let Some((r, e)) = alt {
        base = base.max(size(&json!(r), &e));
    }
    let bytes = base + integer(&window["payloadBytes"]).max(0);
    let messages = integer(&window["messages"]).max(0);
    let reason = if bytes > 1_048_576 {
        format!(
            "model_job_too_large: the smallest conversation this model step can send (the instructions, the run brief, any repair request and the latest turn) makes the private worker job {bytes} bytes, more than its limit of 1048576 bytes; nothing was sent to the model"
        )
    } else if messages > 500 {
        format!(
            "model_job_too_large: the smallest conversation this model step can send has {messages} messages, more than the 500 one private model call carries; nothing was sent to the model"
        )
    } else {
        return None;
    };
    Some(json!({"bytes":bytes,"limitBytes":1048576,"messages":messages,"reason":reason}))
}
fn slots(input: &Value) -> Result<(i32, i32, i32)> {
    let seq = seq(input)?;
    let attempt = input["attempt"]
        .as_i64()
        .and_then(|n| i32::try_from(n).ok())
        .filter(|n| *n > 0)
        .ok_or_else(|| rejected("PoolInputInvalid", "model attempt is required"))?;
    Ok((seq, attempt, seq + 1 + 2 * (attempt.clamp(1, 3) - 1)))
}
struct Record {
    next: Value,
    fail: Option<ActivityError>,
    error: Option<String>,
    cost: i64,
    stat: bool,
}
impl Record {
    fn error(e: ActivityError, message: Option<String>) -> Self {
        Self {
            next: Value::Null,
            fail: Some(e),
            stat: message.is_some(),
            error: message,
            cost: 0,
        }
    }
    fn retry(next: Value, message: String) -> Self {
        Self {
            next,
            fail: None,
            error: Some(message),
            cost: 0,
            stat: true,
        }
    }
}

impl RunActivities {
    async fn reserve_pool(
        &self,
        scope: &WorkEnvelope,
        company: &str,
        input: &Value,
        number: i32,
        target: &Value,
    ) -> Result<()> {
        let (seq, attempt, first) = slots(input)?;
        let route = s(target, "route");
        let call = Call {
            key: format!("{seq}:{attempt}:{number}"),
            step: seq.to_string(),
            attempt,
            route: route.into(),
            version: None,
            pricing: Pricing::from_endpoint(&target["endpoint"]),
        };
        let result = spend::reserve(self, scope, &call, None, true).await?;
        if matches!(result["outcome"].as_str(), Some("reserved" | "existing")) {
            return Ok(());
        }
        let (kind, message) = spend::refusal(&result, route);
        self.model_event(
            scope,
            company,
            first + number - 1,
            "MODEL_FAILED",
            &json!({"route":route,"error":message}),
        )
        .await?;
        Err(rejected(kind, message))
    }
    pub(super) async fn pool_model_plan(&self, input: Value) -> Result<Value> {
        let scope = self.envelope(s(&input, "token"))?;
        let (seq, _, first) = slots(&input)?;
        let mut tx = self.transaction(&scope).await?;
        let r = run(&mut tx, &scope).await?;
        let (company, pool) = self.require_pool(&mut tx, &scope).await?;
        let q: String =
            sqlx::query_scalar("SELECT task_queue FROM worker_pools WHERE id=$1::text::uuid")
                .bind(pool)
                .fetch_one(&mut *tx)
                .await?;
        let routes = model::routes(&r);
        let index = input["routeIndex"]
            .as_u64()
            .map(|i| i as usize)
            .filter(|i| *i < routes.len())
            .unwrap_or(0);
        let route = &routes[index];
        let e = endpoint(&mut tx, &company, route).await?;
        emit(
            &mut tx,
            &scope,
            &company,
            seq,
            "MODEL_REQUESTED",
            &json!({"route":route,"workerPool":q,"messages":input["messages"]}),
        )
        .await?;
        let mut out = json!({"tenantId":scope.tenant_id,"runId":scope.run_id,"route":route,"routeIndex":index,"endpoint":e,"maxOutputTokens":model::allowance(&r,&input["usage"])});
        if let Some(w) = input.get("window") {
            let alt = if let Some(next) = routes.get(index + 1) {
                endpoint(&mut tx, &company, next)
                    .await
                    .ok()
                    .map(|e| (next.as_str(), e))
            } else {
                None
            };
            if let Some(too_large) = too_large(&out, alt, w) {
                emit(&mut tx,&scope,&company,first,"MODEL_FAILED",&json!({"route":route,"error":too_large["reason"],"jobBytes":too_large["bytes"],"limitBytes":too_large["limitBytes"],"messagesSent":too_large["messages"]})).await?;
                out["tooLarge"] = too_large;
            }
        }
        tx.commit().await?;
        if out.get("tooLarge").is_none() {
            self.reserve_pool(&scope, &company, &input, 1, &out).await?;
        }
        Ok(out)
    }
    async fn pool_record_failure(
        &self,
        tx: &mut Tx,
        scope: &WorkEnvelope,
        company: &str,
        input: &Value,
        routes: &[String],
        slot: i32,
    ) -> Result<Record> {
        let out = &input["outcome"];
        let route = s(input, "route");
        let index = input["routeIndex"].as_u64().unwrap_or(0) as usize;
        let error = s(out, "error");
        let mut payload = json!({"route":route,"error":error});
        let mut next = json!({"retry":error});
        let mut fail = None;
        if out["transient"] != true {
            fail = Some(rejected("PermanentModelError", error));
        } else if input["call"] == 1 {
            let allowed=sqlx::query_scalar::<_,Vec<String>>("SELECT allowed_model_routes FROM execution_policies WHERE company_id=$1::text::uuid")
                  .bind(company).fetch_optional(&mut **tx).await?.unwrap_or_else(||vec!["ollama:qwen3:4b".into()]);
            match routes.get(index + 1) {
                Some(n) if allowed.contains(n) => match endpoint(tx, company, n).await {
                    Ok(e) => {
                        next = json!({"fallback":{"route":n,"routeIndex":index+1,"endpoint":e}})
                    }
                    Err(e) => {
                        payload["fallback"] = json!(format!(
                            "the next route {n} cannot be used: {}",
                            error_message(&e)
                        ));
                        fail = Some(e)
                    }
                },
                Some(n) => {
                    payload["fallback"] = json!(format!(
                        "the next route {n} is not allowed by the execution policy"
                    ))
                }
                None => payload["fallback"] = json!("no further route is configured"),
            }
        }
        if next.get("fallback").is_some() {
            emit(
                tx,
                scope,
                company,
                slot,
                "MODEL_FALLBACK",
                &json!({"from":route,"to":next["fallback"]["route"],"reason":error}),
            )
            .await?;
        } else {
            emit(tx, scope, company, slot, "MODEL_FAILED", &payload).await?
        }
        Ok(match fail {
            Some(e) => Record::error(e, Some(error.to_owned())),
            None => Record::retry(next, error.to_owned()),
        })
    }
    async fn decide_pool(
        &self,
        tx: &mut Tx,
        scope: &WorkEnvelope,
        r: &Value,
        input: &Value,
        slot: i32,
    ) -> Result<Record> {
        let company = s(r, "company_id");
        let route = s(input, "route");
        let out = &input["outcome"];
        let routes = model::routes(r);
        if input["routeIndex"]
            .as_u64()
            .and_then(|n| routes.get(n as usize))
            .map(String::as_str)
            != Some(route)
        {
            return Err(rejected("RunNotFound", "route is not one of the run"));
        }
        if let Err(e) = self.require_pool(tx, scope).await {
            emit(
                tx,
                scope,
                company,
                slot,
                "MODEL_FAILED",
                &json!({"route":route,"error":error_message(&e)}),
            )
            .await?;
            return Ok(Record::error(e, None));
        }
        if !outcome_valid(out) {
            let message = "the private worker returned an invalid model result (response outside the pool contract)";
            emit(
                tx,
                scope,
                company,
                slot,
                "MODEL_FAILED",
                &json!({"route":route,"error":message}),
            )
            .await?;
            return Ok(Record::error(rejected("PoolResultInvalid", message), None));
        }
        let e = endpoint(tx, company, route).await?;
        if out["ok"] != true {
            return self
                .pool_record_failure(tx, scope, company, input, &routes, slot)
                .await;
        }
        let mut res = out["response"].clone();
        let pricing = Pricing::from_endpoint(&e);
        if pricing.priced() && res["usageReported"] == false {
            let msg = "model endpoint reported no token usage, so a priced route cannot be metered";
            emit(
                tx,
                scope,
                company,
                slot,
                "MODEL_FAILED",
                &json!({"route":route,"error":msg}),
            )
            .await?;
            return Ok(Record::error(
                rejected("PermanentModelError", msg),
                Some(msg.into()),
            ));
        }
        let cost = aicos_models::spend::call_cost(
            integer(&res["promptTokens"]) as f64,
            integer(&res["completionTokens"]) as f64,
            pricing.prompt as f64,
            pricing.completion as f64,
        ) as i64;
        let text = s(&res, "content");
        let mut preview = clipped(text, 500);
        if text.encode_utf16().count() > 500 {
            preview.push('…')
        }
        let calls = res["toolCalls"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|c| clipped(s(c, "name"), 64))
            .collect::<Vec<_>>();
        let mut payload = json!({"route":route,"adapter":out["adapter"]["id"],"workerPool":true,"promptTokens":res["promptTokens"],"completionTokens":res["completionTokens"],"costMicros":cost,"durationMs":res["durationMs"],"toolCalls":calls,"contentPreview":preview});
        if res["usageReported"] == false {
            payload["usageReported"] = json!(false)
        }
        if res["finishReason"].is_string() {
            payload["finishReason"] = res["finishReason"].clone();
        }
        emit(
            tx,
            scope,
            company,
            seq(input)? + 7,
            "MODEL_COMPLETED",
            &payload,
        )
        .await?;
        let mut usage = input["usage"].clone();
        for (f, d) in [
            ("steps", 1),
            ("promptTokens", integer(&res["promptTokens"])),
            ("completionTokens", integer(&res["completionTokens"])),
            ("costMicros", cost),
        ] {
            usage[f] = json!(integer(&usage[f]) + d);
        }
        sqlx::query("UPDATE agent_runs SET usage=$2,adapter_id=$3 WHERE id=$1::text::uuid AND state='running'").bind(&scope.run_id).bind(usage).bind(s(&out["adapter"],"id")).execute(&mut **tx).await?;
        res["routeIndex"] = input["routeIndex"].clone();
        res["costMicros"] = json!(cost);
        Ok(Record {
            next: json!({"done":res}),
            fail: None,
            stat: true,
            error: None,
            cost,
        })
    }
    pub(super) async fn pool_model_record(&self, input: Value) -> Result<Value> {
        let scope = self.envelope(s(&input, "token"))?;
        let (seq, attempt, first) = slots(&input)?;
        let number = if input["call"] == 1 { 1 } else { 2 };
        let mut tx = self.transaction(&scope).await?;
        let r = run(&mut tx, &scope).await?;
        let company = s(&r, "company_id");
        let mut record = self
            .decide_pool(&mut tx, &scope, &r, &input, first + number - 1)
            .await?;
        tx.commit().await?;
        let key = format!("{seq}:{attempt}:{number}");
        if let Some(done) = record.next.get_mut("done") {
            let settled = spend::settle(self, &scope, &key, done).await?;
            if matches!(
                settled["outcome"].as_str(),
                Some("settled" | "already_settled")
            ) {
                done["costMicros"] = settled["settledMicros"].clone();
            }
        } else {
            spend::ambiguous(
                self,
                &scope,
                &key,
                "the private worker pool call did not complete",
                None,
            )
            .await?;
        }
        if record.stat {
            self.call_stat(
                &scope,
                company,
                s(&input, "route"),
                Duration::from_millis(input["outcome"]["latencyMs"].as_u64().unwrap_or(0)),
                record.cost,
                record.error.as_deref(),
            )
            .await;
        }
        if let Some(e) = record.fail {
            return Err(e);
        }
        if let Some(fallback) = record.next.get("fallback") {
            self.reserve_pool(&scope, company, &input, 2, fallback)
                .await?;
        }
        Ok(record.next)
    }
}
fn error_message(e: &ActivityError) -> String {
    match e {
        ActivityError::Application(v) => v.to_string(),
        _ => "activity cancelled".into(),
    }
}
