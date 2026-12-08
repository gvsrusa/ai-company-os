//! Qualify one operation of one route (owner/admin, `policy.manage`).
//!
//! Everything is resolved and decided before anything is sent: the route and its family adapter,
//! the policy version, endpoint revision and declaration revision the person reviewed, the
//! execution location, the destination, retention consent, the data class (a fixed, content-free
//! probe; no company content is ever sent) and the maximum charge the person confirmed. A refusal
//! sends zero requests. Otherwise exactly one bounded request goes to the route's own destination
//! from the platform worker's location: never a fallback, never a sibling model. The result is an
//! immutable observation with the configured price, the reserved maximum and the settled usage
//! kept apart; a call whose charge cannot be known is `ambiguous`, never settled at a guess.
use super::*;
use axum::http::StatusCode;
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

/// Deadline of the one request. A request still unanswered then is abandoned, and on a priced route
/// its charge stays ambiguous.
const DEADLINE: Duration = Duration::from_secs(20);
const BODY_LIMIT: usize = 1 << 20;
/// The highest maximum charge a single attended qualification call may reserve: the pilot's
/// per-occurrence ceiling ($1), which also bounds the observation's reserved amount.
pub(super) const MAX_CHARGE_CAP: u64 = 1_000_000;
const ACTION: &str = "model_route.qualified";

struct Input {
    route: String,
    operation: Operation,
    reasoning: Option<String>,
    pool: Option<String>,
    declaration_revision: Option<i32>,
    endpoint_version: Option<i32>,
    policy_version: i32,
    max_charge: u64,
}

fn optional_int(
    obj: &serde_json::Map<String, Value>,
    key: &str,
    min: i64,
    errors: &mut Vec<Value>,
) -> Option<i32> {
    match obj.get(key) {
        None | Some(Value::Null) => None,
        Some(v)
            if v.as_i64()
                .is_some_and(|n| n >= min && n <= i64::from(i32::MAX)) =>
        {
            v.as_i64().map(|n| n as i32)
        }
        other => {
            errors.push(issue(
                key,
                &format!(
                    "Invalid input: expected an integer >= {min} or null, received {}",
                    type_name(other)
                ),
            ));
            None
        }
    }
}

fn input_data(req: &Request) -> Result<(Input, Value), Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let route = match obj.get("route").and_then(Value::as_str) {
        Some(s) if declare::route_ok(s) => s.to_owned(),
        _ => {
            errors.push(issue(
                "route",
                "must look like provider:model, e.g. ollama:qwen3:4b",
            ));
            String::new()
        }
    };
    let operation = obj
        .get("operation")
        .and_then(Value::as_str)
        .and_then(Operation::parse);
    if operation.is_none() {
        errors.push(issue(
            "operation",
            "must be one of chat, toolCall, imageInput",
        ));
    }
    let reasoning = match obj.get("reasoning") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if ["low", "medium", "high"].contains(&s.as_str()) => {
            Some(s.clone())
        }
        _ => {
            errors.push(issue("reasoning", "must be low, medium, high or null"));
            None
        }
    };
    let pool = match obj.get("location") {
        Some(Value::Object(l)) if l.get("kind") == Some(&json!("platform")) && l.len() == 1 => None,
        Some(Value::Object(l))
            if l.get("kind") == Some(&json!("workerPool"))
                && l.len() == 2
                && l.get("workerPoolId")
                    .and_then(Value::as_str)
                    .and_then(crate::http::parsed_uuid)
                    .is_some() =>
        {
            l["workerPoolId"].as_str().map(str::to_ascii_lowercase)
        }
        _ => {
            errors.push(issue(
                "location",
                "must be {kind: platform} or {kind: workerPool, workerPoolId}",
            ));
            None
        }
    };
    let declaration_revision = optional_int(obj, "declarationRevision", 1, &mut errors);
    let endpoint_version = optional_int(obj, "endpointVersion", 1, &mut errors);
    let policy_version = match obj.get("policyVersion") {
        Some(v)
            if v.as_i64()
                .is_some_and(|n| (0..=i64::from(i32::MAX)).contains(&n)) =>
        {
            v.as_i64().unwrap_or(0) as i32
        }
        other => {
            errors.push(issue(
                "policyVersion",
                &format!(
                    "Invalid input: expected an integer >= 0, received {}",
                    type_name(other)
                ),
            ));
            0
        }
    };
    let max_charge = match obj.get("maxChargeMicros") {
        Some(v) if v.as_u64().is_some_and(|n| n <= 1_000_000_000_000) => v.as_u64().unwrap_or(0),
        other => {
            errors.push(issue(
                "maxChargeMicros",
                &format!(
                    "Invalid input: expected the confirmed maximum charge in integer microdollars, received {}",
                    type_name(other)
                ),
            ));
            0
        }
    };
    input::check_keys(
        obj,
        &[
            "route",
            "operation",
            "reasoning",
            "location",
            "declarationRevision",
            "endpointVersion",
            "policyVersion",
            "maxChargeMicros",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let canonical = Value::Object(obj.clone());
    Ok((
        Input {
            route,
            operation: operation.ok_or(Problem::Internal)?,
            reasoning,
            pool,
            declaration_revision,
            endpoint_version,
            policy_version,
            max_charge,
        },
        canonical,
    ))
}

/// The recorded result of one attempt, before it is written.
#[derive(Default)]
struct Outcome {
    status: &'static str,
    code: Option<&'static str>,
    reason: String,
    sent: bool,
    http: Option<u16>,
    latency: Option<i64>,
    settlement: &'static str,
    settled: Option<u64>,
    usage: Option<(u64, u64)>,
    tool_call: Option<bool>,
}
fn refused(status: &'static str, code: &'static str, reason: impl Into<String>) -> Outcome {
    Outcome {
        status,
        code: Some(code),
        reason: reason.into(),
        settlement: "none",
        ..Default::default()
    }
}

struct Probe {
    url: url::Url,
    body: String,
    key: Option<Zeroizing<String>>,
    family: capability::Family,
    rates: (u64, u64),
    reserved: u64,
}

/// What an answered or unanswered request leaves as charge. A free route settles at zero; a priced
/// one settles only from reported usage within the reserved bound.
fn charge(o: &mut Outcome, p: &Probe, delivered: Option<bool>) {
    let priced = p.rates != (0, 0);
    if !priced {
        o.settlement = "free";
        o.settled = Some(0);
        return;
    }
    match (delivered, o.usage) {
        (Some(false), _) => o.settlement = "none",
        (_, Some((prompt, completion))) => {
            let amount = capability::settled(prompt, completion, p.rates.0, p.rates.1);
            if amount <= p.reserved {
                o.settlement = "settled";
                o.settled = Some(amount);
            } else {
                o.settlement = "ambiguous";
                if o.status == "qualified" {
                    o.status = "failed";
                }
                o.code = Some("usage_exceeds_bound");
                o.reason = format!(
                    "The reported usage costs {amount} microdollars, above the reserved {}: the charge needs reconciliation.",
                    p.reserved
                );
            }
        }
        _ => o.settlement = "ambiguous",
    }
}

async fn send(app: &App, p: &Probe) -> Outcome {
    let Some(client) = app.provider_http.as_ref() else {
        return refused(
            "unavailable",
            "no_outbound_client",
            "This deployment has no outbound model client configured, so nothing was sent.",
        );
    };
    let started = Instant::now();
    let mut request = client
        .post(p.url.clone())
        .header("content-type", "application/json")
        .header("accept", "application/json")
        .body(p.body.clone());
    if let Some(key) = &p.key {
        request = request.bearer_auth(key.as_str());
    }
    let read = async {
        let mut response = request.send().await?;
        let status = response.status();
        let mut bytes = Vec::new();
        let mut complete = true;
        if status.is_success() {
            while let Some(chunk) = response.chunk().await? {
                if bytes.len() + chunk.len() > BODY_LIMIT {
                    complete = false;
                    break;
                }
                bytes.extend_from_slice(&chunk);
            }
        }
        Ok::<_, reqwest::Error>((status, bytes, complete))
    };
    let mut o = Outcome {
        sent: true,
        ..Default::default()
    };
    let (status, bytes, complete) = match tokio::time::timeout(DEADLINE, read).await {
        Err(_) => {
            o.status = "unreachable";
            o.code = Some("deadline");
            o.reason =
                "No complete answer arrived within 20 seconds; the request was abandoned.".into();
            charge(&mut o, p, None);
            return o;
        }
        Ok(Err(e)) => {
            o.status = "unreachable";
            let not_sent = e.is_connect();
            o.code = Some(if not_sent { "connect" } else { "transport" });
            o.reason = if not_sent {
                "No connection could be made to the destination.".into()
            } else {
                "The request failed before a complete answer arrived.".into()
            };
            charge(&mut o, p, if not_sent { Some(false) } else { None });
            return o;
        }
        Ok(Ok(v)) => v,
    };
    o.latency = Some(started.elapsed().as_millis().min(i64::MAX as u128) as i64);
    let code = status.as_u16();
    o.http = Some(code);
    if !status.is_success() {
        (o.status, o.code, o.reason) = match code {
            300..=399 => (
                "unreachable",
                Some("redirected"),
                format!("The destination redirected ({code}); redirects are not followed."),
            ),
            401 | 403 => (
                "authRequired",
                Some("credential_refused"),
                format!("The destination refused the credential ({code})."),
            ),
            404 => (
                "unsupported",
                Some("model_not_found"),
                "The destination does not serve this model (404).".into(),
            ),
            _ => (
                "failed",
                Some("http_status"),
                format!("The destination answered with status {code}."),
            ),
        };
        // A refused request (4xx) is not a delivered completion; a 5xx may have been processed.
        charge(&mut o, p, if code < 500 { Some(false) } else { None });
        return o;
    }
    if !complete {
        (o.status, o.code, o.reason) = (
            "failed",
            Some("answer_too_large"),
            "The answer is larger than 1 MiB, so it was not read.".into(),
        );
        charge(&mut o, p, None);
        return o;
    }
    let text = String::from_utf8_lossy(&bytes);
    match capability::evaluate(p.family, op_of(p), &text, p.rates != (0, 0)) {
        capability::Verdict::Qualified {
            prompt,
            completion,
            tool_call,
        } => {
            o.status = "qualified";
            o.reason = "The model answered the operation from the platform worker.".into();
            o.usage = prompt.zip(completion);
            o.tool_call = Some(tool_call);
        }
        capability::Verdict::Failed {
            code,
            reason,
            usage,
        } => {
            o.status = "failed";
            o.code = Some(code);
            o.reason = reason;
            o.usage = usage;
        }
    }
    charge(&mut o, p, Some(true));
    o
}

/// The probe body already encodes the operation: a tool-call body declares the probe tool.
fn op_of(p: &Probe) -> Operation {
    if p.body.contains(capability::PROBE_TOOL) {
        Operation::ToolCall
    } else {
        Operation::Chat
    }
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    qualify(&app, &id, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn qualify(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let company = uuid_param("companyId", key)?;
    let (input, canonical) = input_data(&req)?;
    let path = req.uri().path().to_owned();
    let idem = crate::idempotency::PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        &path,
        &canonical,
    )?;
    // The send happens between two commits, so `replay`'s own lock does not cover it: hold the
    // key's effect lock until the result is stored, so one key sends at most one request.
    let held = idem
        .hold(
            &app.db,
            "A qualification check with this Idempotency-Key is still in progress. Try again shortly to see its result.",
        )
        .await?;
    if let Some((code, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((code, Entity(body)).into_response());
    }
    ensure_company(&mut ctx.tx, &company).await?;
    let s = snapshot(&mut ctx.tx, &company).await?;
    let route = input.route.as_str();
    if s.policy_version != input.policy_version {
        return Err(Problem::PreconditionFailed(
            "The execution policy changed since you reviewed it. Reload and qualify again.",
            Some(s.policy_version),
        ));
    }
    let endpoint = s.endpoint(route).cloned();
    if endpoint.as_ref().map(|e| e.version) != input.endpoint_version {
        return Err(Problem::PreconditionFailed(
            "The model endpoint changed since you reviewed it. Reload and qualify again.",
            endpoint.as_ref().map(|e| e.version),
        ));
    }
    let declaration = s.declarations.get(route).cloned();
    if declaration.as_ref().map(|d| d.revision) != input.declaration_revision {
        return Err(Problem::PreconditionFailed(
            "The route's capability declaration changed since you reviewed it. Reload and qualify again.",
            declaration.as_ref().map(|d| d.revision),
        ));
    }
    if let Some(pool) = &input.pool {
        let found: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM worker_pools WHERE id=$1::text::uuid AND company_id=$2::text::uuid)",
        )
        .bind(pool)
        .bind(&company)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if !found {
            return Err(Problem::InvalidInput(
                "The worker pool is not one of this company's pools.",
                json!([issue(
                    "location.workerPoolId",
                    "not one of this company's worker pools"
                )]),
            ));
        }
    }
    let family = capability::family(route);
    let model = capability::model_name(route).unwrap_or("").to_owned();
    let rates = s.rates(route);
    let paid = rates.is_some_and(|r| r != (0, 0));
    let op = input.operation;
    let max = match rates {
        Some((p, c)) if op.sendable() => capability::max_charge(&model, op, p, c),
        _ => 0,
    };
    if max != input.max_charge {
        return Err(Problem::PreconditionFailed(
            "The maximum charge of this check changed since you confirmed it (price or bound). Reload, review the new maximum and qualify again.",
            None,
        ));
    }
    let allowed = s.allowed.iter().any(|r| r == route);
    let url = call_url(route, endpoint.as_ref());
    let store = endpoint.as_ref().is_some_and(|e| e.store);
    let consented = endpoint
        .as_ref()
        .is_some_and(|e| e.marker.as_deref() == Some(e.base_url.as_str()));
    let declared_modality = op.modality() == "text"
        || declaration
            .as_ref()
            .is_some_and(|d| d.modalities.iter().any(|m| m == op.modality()));

    // Decide before sending anything. Every refusal here sends zero requests.
    // The refusal is the recorded outcome itself, built once and consumed right after.
    #[allow(clippy::result_large_err)]
    let decided: Result<Probe, Outcome> = (|| {
        let Some(family) = family else {
            return Err(refused(
                "unsupported",
                "no_adapter",
                "This build has no adapter for the route's provider family; it is tracked separately and nothing was sent.",
            ));
        };
        if !allowed {
            return Err(refused(
                "policyDenied",
                "route_not_allowed",
                format!(
                    "Execution policy version {} does not allow {route}, so nothing was sent.",
                    s.policy_version
                ),
            ));
        }
        if family.prefix == "openai-compatible" && endpoint.is_none() {
            return Err(refused(
                "unavailable",
                "endpoint_missing",
                format!(
                    "No model endpoint named {} is configured for this company.",
                    crate::resources::readiness::routes::endpoint_alias(route).unwrap_or("")
                ),
            ));
        }
        if let Some(level) = &input.reasoning {
            let declared = declaration
                .as_ref()
                .and_then(|d| d.reasoning.as_ref())
                .is_some_and(|l| l.contains(level));
            return Err(if declared {
                refused(
                    "unsupported",
                    "reasoning_not_sent",
                    format!(
                        "The {} adapter sends no reasoning control, so reasoning \"{level}\" cannot be observed; nothing was sent.",
                        family.adapter
                    ),
                )
            } else {
                refused(
                    "unsupported",
                    "reasoning_not_declared",
                    format!(
                        "Reasoning \"{level}\" is not declared for this route, so nothing was sent."
                    ),
                )
            });
        }
        if !op.sendable() {
            return Err(if !declared_modality {
                refused(
                    "unsupported",
                    "modality_not_declared",
                    format!(
                        "The {} input is not declared for this route, so nothing was sent.",
                        op.modality()
                    ),
                )
            } else if paid {
                refused(
                    "policyDenied",
                    "unpriced_modality",
                    format!(
                        "The configured price covers text tokens only; {} input has no price, so its charge could not be bounded and nothing was sent.",
                        op.modality()
                    ),
                )
            } else {
                refused(
                    "unsupported",
                    "modality_not_sent",
                    format!(
                        "No adapter sends {} input yet, so nothing was sent.",
                        op.modality()
                    ),
                )
            });
        }
        if input.pool.is_some() {
            return Err(if paid {
                refused(
                    "policyDenied",
                    "pool_paid_route",
                    "A private worker pool cannot bound a paid call in advance, so the route is refused there and nothing was sent.",
                )
            } else {
                refused(
                    "unavailable",
                    "pool_no_qualification",
                    "Private worker pools have no qualification path yet; nothing was sent from here or anywhere else.",
                )
            });
        }
        let Some(url) = url.clone() else {
            return Err(refused(
                "policyDenied",
                "destination_not_allowed",
                "The destination is not one model calls may be sent to (scheme, port or address), so nothing was sent.",
            ));
        };
        if endpoint.is_some() && !app.loopback_models && loopback(&url) {
            return Err(refused(
                "policyDenied",
                "loopback_disabled",
                "Loopback model endpoints are disabled on this deployment, so nothing was sent.",
            ));
        }
        if max > MAX_CHARGE_CAP {
            return Err(refused(
                "policyDenied",
                "max_charge_over_cap",
                format!(
                    "The maximum charge ({max} microdollars) is above the {MAX_CHARGE_CAP} microdollar ceiling of one check, so nothing was sent."
                ),
            ));
        }
        if store && !consented {
            return Err(refused(
                "policyDenied",
                "retention_consent_missing",
                "Stored completions are on without an acknowledgement for this destination, so nothing was sent.",
            ));
        }
        let body =
            capability::probe_body(family, &model, op, store && consented).ok_or_else(|| {
                refused(
                    "unsupported",
                    "modality_not_sent",
                    "The adapter cannot send this operation.",
                )
            })?;
        Ok(Probe {
            url,
            body,
            key: None,
            family,
            rates: rates.unwrap_or((0, 0)),
            reserved: max,
        })
    })();
    let decided = match decided {
        Ok(mut probe) => {
            let reference = endpoint.as_ref().and_then(|e| e.credential_ref.as_deref());
            match secrets::credential(
                app,
                &mut ctx,
                &company,
                reference,
                "the qualification check",
            )
            .await
            {
                Ok(key) => {
                    probe.key = key;
                    Ok(probe)
                }
                Err(Problem::LifecycleConflict(reason) | Problem::NotReadyDetail(reason)) => {
                    Err(refused("authRequired", "credential_unavailable", reason))
                }
                Err(e) => return Err(e),
            }
        }
        Err(o) => Err(o),
    };
    // The request runs outside the transaction: a slow destination must not hold a connection.
    ctx.tx.commit().await?;
    let (outcome, probe) = match decided {
        Ok(probe) => (send(app, &probe).await, Some(probe)),
        Err(o) => (o, None),
    };
    let store_requested = probe.is_some() && store && consented && outcome.sent;
    let reserved = if outcome.sent {
        probe.as_ref().map_or(0, |p| p.reserved)
    } else {
        0
    };
    let price = endpoint
        .as_ref()
        .filter(|_| route.starts_with("openai-compatible:"));

    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let obs: String = sqlx::query_scalar(
        "INSERT INTO model_qualification_observations(tenant_id,company_id,route,operation,reasoning,declaration_revision,
           endpoint_id,endpoint_version,adapter_protocol,adapter_version,location,worker_pool_id,credential_ref,credential_revision,
           policy_version,destination,outcome,code,reason,requests_sent,store_requested,http_status,latency_ms,
           price_prompt_per1k_micros,price_completion_per1k_micros,reserved_max_micros,settlement,settled_micros,
           prompt_tokens,completion_tokens,tool_call_observed,request_id,observed_by)
         VALUES($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7::text::uuid,$8,$9,$10,$11,$12::text::uuid,$13,$14,$15,$16,$17,$18,$19,$20,$21,
           $22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32::text::uuid,$33::text::uuid) RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(route)
    .bind(op.as_str())
    .bind(&input.reasoning)
    .bind(declaration.as_ref().map(|d| d.revision))
    .bind(endpoint.as_ref().map(|e| e.id.as_str()))
    .bind(endpoint.as_ref().map(|e| e.version))
    .bind(family.map(|f| f.protocol))
    .bind(family.map(|f| f.adapter))
    .bind(if input.pool.is_some() { "workerPool" } else { "platform" })
    .bind(&input.pool)
    .bind(endpoint.as_ref().and_then(|e| e.credential_ref.as_deref()))
    .bind(endpoint.as_ref().and_then(|e| e.credential_revision))
    .bind(s.policy_version)
    .bind(url.as_ref().map(origin))
    .bind(outcome.status)
    .bind(outcome.code)
    .bind(outcome.reason.chars().take(500).collect::<String>())
    .bind(i16::from(outcome.sent))
    .bind(store_requested)
    .bind(outcome.http.map(|c| c as i16))
    .bind(outcome.latency.map(|l| l.min(i64::from(i32::MAX)) as i32))
    .bind(price.map(|e| e.prompt_rate))
    .bind(price.map(|e| e.completion_rate))
    .bind(if outcome.settlement == "free" { 0 } else { reserved as i64 })
    .bind(outcome.settlement)
    .bind(outcome.settled.map(|n| n as i64))
    .bind(outcome.usage.map(|u| u.0.min(i32::MAX as u64) as i32))
    .bind(outcome.usage.map(|u| u.1.min(i32::MAX as u64) as i32))
    .bind(outcome.tool_call)
    .bind(&id.0)
    .bind(&ctx.user)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let mut body = observation(&mut ctx.tx, &obs).await?;
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &obs,
        kind: "model_qualification",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        ACTION,
        "ModelRouteQualified",
        body.clone(),
        json!({"observationId":obs,"companyId":company,"route":route,"operation":op.as_str(),
            "status":outcome.status}),
    )
    .await?;
    body["current"] = json!(true);
    body["staleReason"] = Value::Null;
    idem.store(&mut ctx.tx, &body).await?;
    ctx.tx.commit().await?;
    if let Some(held) = held {
        // The result is stored; releasing the lock lets a waiting same-key request replay it.
        let _ = held.commit().await;
    }
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn probe(rates: (u64, u64), reserved: u64) -> Probe {
        Probe {
            url: "http://127.0.0.1:1/x".parse().unwrap(),
            body: String::new(),
            key: None,
            family: capability::COMPATIBLE,
            rates,
            reserved,
        }
    }

    #[test]
    fn settlement_keeps_reserved_and_settled_apart() {
        let mut o = Outcome {
            status: "qualified",
            usage: Some((100, 10)),
            ..Default::default()
        };
        charge(&mut o, &probe((1000, 1000), 500), Some(true));
        assert_eq!((o.settlement, o.settled), ("settled", Some(110)));
        let mut o = Outcome {
            status: "qualified",
            usage: Some((1000, 1000)),
            ..Default::default()
        };
        charge(&mut o, &probe((1000, 1000), 500), Some(true));
        assert_eq!((o.settlement, o.status), ("ambiguous", "failed"));
        assert_eq!(o.settled, None);
        let mut o = Outcome::default();
        charge(&mut o, &probe((1000, 0), 500), None);
        assert_eq!(o.settlement, "ambiguous");
        let mut o = Outcome::default();
        charge(&mut o, &probe((1000, 0), 500), Some(false));
        assert_eq!(o.settlement, "none");
        let mut o = Outcome::default();
        charge(&mut o, &probe((0, 0), 0), None);
        assert_eq!((o.settlement, o.settled), ("free", Some(0)));
    }
}
