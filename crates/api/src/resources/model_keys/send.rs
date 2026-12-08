//! One reviewed batch against one endpoint's key group (owner/admin, `policy.manage`,
//! Idempotency-Key required): `discover` lists the endpoint's models with one reference; `testOne`
//! and `testAll` send the fixed, content-free chat probe with each selected reference (at most two
//! in flight); `rotate` makes one logical bounded call, trying references in group order and
//! advancing only on a definitive rejection known to precede billable execution.
//!
//! Everything is decided before anything is sent: the group, endpoint and policy revisions the
//! person reviewed, the destination by the platform worker's rules, retention consent, the named
//! model being allowed, and the approved total charge. Then the batch (the logical call) is
//! claimed under the caller's key and committed. Each attempt is claimed with its reserved maximum
//! and exact reference revision and committed *before* transmission, and finished once after.
//! A sender lost after transmission leaves the attempt claimed (outcome unknown) and the batch
//! unfinished; a replay of the same key returns that state and sends nothing.
use super::*;
use aicos_models::capability::{self, Operation};
use aicos_models::key_group::Disposition;
use axum::http::StatusCode;
use futures_util::StreamExt;
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

const DEADLINE: Duration = Duration::from_secs(20);
const BODY_LIMIT: usize = 1 << 20;
/// The most one reviewed batch may reserve in total, and one probe at most: $1.
pub(super) const MAX_TOTAL: u64 = 1_000_000;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Discover,
    TestOne,
    TestAll,
    Rotate,
}

impl Kind {
    fn parse(s: &str) -> Option<Self> {
        match s {
            "discover" => Some(Self::Discover),
            "testOne" => Some(Self::TestOne),
            "testAll" => Some(Self::TestAll),
            "rotate" => Some(Self::Rotate),
            _ => None,
        }
    }
    fn as_str(self) -> &'static str {
        match self {
            Self::Discover => "discover",
            Self::TestOne => "testOne",
            Self::TestAll => "testAll",
            Self::Rotate => "rotate",
        }
    }
}

struct Input {
    kind: Kind,
    group_revision: i32,
    endpoint_version: i32,
    policy_version: i32,
    model: Option<String>,
    position: Option<i16>,
    max_total: u64,
}

fn int(obj: &serde_json::Map<String, Value>, key: &str, min: i64, errors: &mut Vec<Value>) -> i32 {
    match obj.get(key) {
        Some(v)
            if v.as_i64()
                .is_some_and(|n| (min..=i64::from(i32::MAX)).contains(&n)) =>
        {
            v.as_i64().unwrap_or(0) as i32
        }
        other => {
            errors.push(issue(
                key,
                &format!(
                    "Invalid input: expected an integer >= {min}, received {}",
                    type_name(other)
                ),
            ));
            0
        }
    }
}

fn input_data(req: &Request) -> Result<(Input, Value), Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .and_then(Kind::parse);
    if kind.is_none() {
        errors.push(issue(
            "kind",
            "must be one of discover, testOne, testAll, rotate",
        ));
    }
    let group_revision = int(obj, "groupRevision", 1, &mut errors);
    let endpoint_version = int(obj, "endpointVersion", 1, &mut errors);
    let policy_version = int(obj, "policyVersion", 0, &mut errors);
    let model = match obj.get("model") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if model_ok(s) => Some(s.clone()),
        _ => {
            errors.push(issue(
                "model",
                "must be a model name of 1-100 characters [A-Za-z0-9._:/-], or null",
            ));
            None
        }
    };
    let position = match obj.get("position") {
        None | Some(Value::Null) => None,
        Some(v) if v.as_i64().is_some_and(|n| (1..=8).contains(&n)) => v.as_i64().map(|n| n as i16),
        _ => {
            errors.push(issue("position", "must be an integer from 1 to 8, or null"));
            None
        }
    };
    let max_total = match obj.get("maxTotalChargeMicros") {
        Some(v) if v.as_u64().is_some_and(|n| n <= 1_000_000_000_000) => v.as_u64().unwrap_or(0),
        other => {
            errors.push(issue(
                "maxTotalChargeMicros",
                &format!(
                    "Invalid input: expected the approved total charge in integer microdollars, received {}",
                    type_name(other)
                ),
            ));
            0
        }
    };
    match kind {
        Some(Kind::Discover) if model.is_some() => {
            errors.push(issue("model", "discovery names no model; send null"))
        }
        Some(Kind::TestOne | Kind::TestAll | Kind::Rotate) if model.is_none() => errors.push(
            issue("model", "required: the named model the check sends to"),
        ),
        _ => {}
    }
    match kind {
        Some(Kind::TestOne) if position.is_none() => {
            errors.push(issue("position", "required: the reference to test"))
        }
        Some(Kind::TestAll | Kind::Rotate) if position.is_some() => errors.push(issue(
            "position",
            "a batch over the whole group names no position; send null",
        )),
        _ => {}
    }
    input::check_keys(
        obj,
        &[
            "kind",
            "groupRevision",
            "endpointVersion",
            "policyVersion",
            "model",
            "position",
            "maxTotalChargeMicros",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok((
        Input {
            kind: kind.ok_or(Problem::Internal)?,
            group_revision,
            endpoint_version,
            policy_version,
            model,
            position,
            max_total,
        },
        Value::Object(obj.clone()),
    ))
}

/// The approved total of a batch: one probe's maximum for each reference that may be billed.
/// A rotating call bills at most one reference, because it advances only past rejections that
/// precede billable execution.
fn approved_total(kind: Kind, per_probe: u64, probes: usize) -> u64 {
    match kind {
        Kind::Discover => 0,
        Kind::TestOne | Kind::Rotate => per_probe,
        Kind::TestAll => per_probe.saturating_mul(probes as u64),
    }
}

/// One planned attempt.
struct Step {
    sequence: i16,
    position: i16,
    credential_ref: String,
    /// Recorded without sending: (code, reason).
    skip: Option<(&'static str, String)>,
}

/// What every attempt of the batch shares.
struct Plan {
    batch: String,
    company: String,
    endpoint: String,
    group: String,
    revision: i32,
    endpoint_version: i32,
    operation: &'static str,
    route: Option<String>,
    destination: String,
    url: url::Url,
    body: Option<String>,
    rates: (u64, u64),
    reserved: u64,
    request_id: String,
}

/// The recorded result of one attempt.
struct Outcome {
    disposition: Disposition,
    code: Option<&'static str>,
    reason: String,
    sent: bool,
    http: Option<u16>,
    latency: Option<i64>,
    backoff: Option<u64>,
    models: Option<Vec<String>>,
    settlement: &'static str,
    settled: Option<u64>,
    usage: Option<(u64, u64)>,
}

impl Outcome {
    fn unsent(disposition: Disposition, code: &'static str, reason: impl Into<String>) -> Self {
        Self {
            disposition,
            code: Some(code),
            reason: reason.into(),
            sent: false,
            http: None,
            latency: None,
            backoff: None,
            models: None,
            settlement: "none",
            settled: None,
            usage: None,
        }
    }
}

/// The charge an answered or unanswered probe leaves. A free route settles at zero; a priced one
/// settles only from reported usage within the reserved bound, otherwise it is ambiguous.
fn charge(o: &mut Outcome, rates: (u64, u64), reserved: u64, delivered: Option<bool>) {
    if !o.sent || delivered == Some(false) {
        o.settlement = "none";
        o.settled = None;
        return;
    }
    if rates == (0, 0) {
        o.settlement = "free";
        o.settled = Some(0);
        return;
    }
    match o.usage {
        Some((p, c)) => {
            let amount = capability::settled(p, c, rates.0, rates.1);
            if amount <= reserved {
                o.settlement = "settled";
                o.settled = Some(amount);
            } else {
                o.settlement = "ambiguous";
                o.settled = None;
                if o.disposition == Disposition::Ok {
                    o.disposition = Disposition::Failed;
                }
                o.code = Some("usage_exceeds_bound");
                o.reason = format!(
                    "The reported usage costs {amount} microdollars, above the reserved {reserved}: the charge needs reconciliation."
                );
            }
        }
        None => {
            o.settlement = "ambiguous";
            o.settled = None;
        }
    }
}

/// Raw result of one transmission.
struct Wire {
    sent: bool,
    deadline: bool,
    transport: bool,
    status: Option<u16>,
    retry_after: Option<String>,
    body: Option<Vec<u8>>,
    complete: bool,
    latency: Option<i64>,
}

async fn transmit(app: &App, plan: &Plan, key: Option<&Zeroizing<String>>) -> Option<Wire> {
    let client = app.provider_http.as_ref()?;
    let started = Instant::now();
    let mut request = match &plan.body {
        Some(body) => client
            .post(plan.url.clone())
            .header("content-type", "application/json")
            .body(body.clone()),
        None => client.get(plan.url.clone()),
    }
    .header("accept", "application/json");
    if let Some(key) = key {
        request = request.bearer_auth(key.as_str());
    }
    let read = async {
        let mut response = request.send().await?;
        let status = response.status();
        let retry_after = response
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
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
        Ok::<_, reqwest::Error>((status.as_u16(), retry_after, bytes, complete))
    };
    let mut w = Wire {
        sent: true,
        deadline: false,
        transport: false,
        status: None,
        retry_after: None,
        body: None,
        complete: false,
        latency: None,
    };
    match tokio::time::timeout(DEADLINE, read).await {
        Err(_) => w.deadline = true,
        Ok(Err(e)) => {
            w.sent = !e.is_connect();
            w.transport = true;
        }
        Ok(Ok((status, retry_after, bytes, complete))) => {
            w.latency = Some(started.elapsed().as_millis().min(i64::MAX as u128) as i64);
            w.status = Some(status);
            w.retry_after = retry_after;
            w.body = Some(bytes);
            w.complete = complete;
        }
    }
    Some(w)
}

fn base(disposition: Disposition, code: Option<&'static str>, reason: String, w: &Wire) -> Outcome {
    Outcome {
        disposition,
        code,
        reason,
        sent: w.sent,
        http: w.status,
        latency: w.latency,
        backoff: None,
        models: None,
        settlement: "none",
        settled: None,
        usage: None,
    }
}

/// Classify a discovery listing. Listing models is not a billable model call.
fn discovered(w: &Wire) -> Outcome {
    let mut o = if !w.sent {
        base(
            Disposition::Unreachable,
            Some("connect"),
            "No connection could be made to the destination; nothing was sent.".into(),
            w,
        )
    } else if w.deadline || w.transport {
        base(
            Disposition::Unreachable,
            Some(if w.deadline { "deadline" } else { "transport" }),
            "No complete listing arrived.".into(),
            w,
        )
    } else {
        match w.status {
            Some(s) if (200..300).contains(&s) => match (
                w.complete,
                std::str::from_utf8(w.body.as_deref().unwrap_or_default())
                    .map_err(|_| "malformed")
                    .and_then(key_group::parse_models),
            ) {
                (false, _) => base(
                    Disposition::Failed,
                    Some("answer_too_large"),
                    "The listing is larger than 1 MiB, so it was not read.".into(),
                    w,
                ),
                (true, Ok((ids, truncated))) => {
                    let mut o = base(
                        Disposition::Ok,
                        None,
                        format!(
                            "The destination listed {} model{}{}.",
                            ids.len(),
                            if ids.len() == 1 { "" } else { "s" },
                            if truncated {
                                " (the first 500 kept)"
                            } else {
                                ""
                            }
                        ),
                        w,
                    );
                    o.models = Some(ids);
                    o
                }
                (true, Err(code)) => base(
                    Disposition::Unsupported,
                    Some(if code == "malformed" {
                        "malformed"
                    } else {
                        "not_a_listing"
                    }),
                    "The answer is not a model listing this build can read.".into(),
                    w,
                ),
            },
            Some(s) => {
                let (d, code) = key_group::classify_discovery_status(s);
                let mut o = base(d, Some(code), status_reason(d, s), w);
                if d == Disposition::RateLimited {
                    o.backoff = Some(key_group::backoff_secs(w.retry_after.as_deref()));
                }
                o
            }
            None => base(
                Disposition::Failed,
                Some("transport"),
                "No answer arrived.".into(),
                w,
            ),
        }
    };
    if o.sent {
        o.settlement = "free";
        o.settled = Some(0);
    }
    o
}

fn status_reason(d: Disposition, s: u16) -> String {
    match d {
        Disposition::InvalidCredential => {
            format!("The destination refused the credential ({s}) before doing any work.")
        }
        Disposition::NotEntitled => {
            format!("The destination does not serve this model to this key ({s}).")
        }
        Disposition::RateLimited => format!("The destination rate-limited this key ({s})."),
        Disposition::Unsupported => {
            format!("The destination offers no model listing ({s}).")
        }
        Disposition::Ambiguous => format!(
            "The destination failed ({s}) after receiving the request; it may have been processed."
        ),
        _ => format!("The destination answered with status {s}."),
    }
}

/// Classify a chat probe and settle its charge.
fn probed(w: &Wire, plan: &Plan) -> Outcome {
    let priced = plan.rates != (0, 0);
    if !w.sent {
        return Outcome::unsent(
            Disposition::Unreachable,
            "connect",
            "No connection could be made to the destination; nothing was sent.",
        );
    }
    let mut o;
    let delivered;
    if w.deadline || w.transport {
        o = base(
            Disposition::Ambiguous,
            Some(if w.deadline { "deadline" } else { "transport" }),
            if w.deadline {
                "No complete answer arrived within 20 seconds; the request may have been processed."
                    .into()
            } else {
                "The request failed after it was sent; it may have been processed.".into()
            },
            w,
        );
        delivered = None;
    } else {
        let s = w.status.unwrap_or(0);
        if !(200..300).contains(&s) {
            let (d, code) = key_group::classify_call_status(s);
            o = base(d, Some(code), status_reason(d, s), w);
            if d == Disposition::RateLimited {
                o.backoff = Some(key_group::backoff_secs(w.retry_after.as_deref()));
            }
            delivered = if s < 500 { Some(false) } else { None };
        } else if !w.complete {
            o = base(
                Disposition::Ambiguous,
                Some("answer_too_large"),
                "The answer is larger than 1 MiB, so it was not read.".into(),
                w,
            );
            delivered = None;
        } else {
            let text = String::from_utf8_lossy(w.body.as_deref().unwrap_or_default());
            match capability::evaluate(capability::COMPATIBLE, Operation::Chat, &text, priced) {
                capability::Verdict::Qualified {
                    prompt, completion, ..
                } => {
                    o = base(
                        Disposition::Ok,
                        None,
                        "The model answered the check with this reference.".into(),
                        w,
                    );
                    o.usage = prompt.zip(completion);
                }
                capability::Verdict::Failed {
                    code,
                    reason,
                    usage,
                } => {
                    o = base(Disposition::Failed, Some(code), reason, w);
                    o.usage = usage;
                }
            }
            delivered = Some(true);
        }
    }
    charge(&mut o, plan.rates, plan.reserved, delivered);
    o
}

async fn credential_revision(
    tx: &mut Tx,
    company: &str,
    reference: &str,
) -> Result<Option<i32>, Problem> {
    let Some(name) = reference.strip_prefix("vault:") else {
        return Ok(None);
    };
    Ok(sqlx::query_scalar(
        "SELECT version FROM tenant_secrets WHERE company_id=$1::text::uuid AND name=$2",
    )
    .bind(company)
    .bind(name)
    .fetch_optional(&mut **tx)
    .await?)
}

async fn insert(
    ctx: &mut TenantScope,
    plan: &Plan,
    step: &Step,
    revision: Option<i32>,
    finished: Option<&Outcome>,
) -> Result<String, Problem> {
    let reserved = if finished.is_some() { 0 } else { plan.reserved };
    Ok(sqlx::query_scalar(
        "INSERT INTO model_key_attempts(tenant_id,company_id,batch_id,group_id,group_revision,sequence,position,
           credential_ref,credential_revision,endpoint_version,operation,route,destination,state,disposition,code,reason,
           requests_sent,reserved_max_micros,settlement,request_id,claimed_by,finished_at)
         VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
           $18,$19,$20,$21::text::uuid,$22::text::uuid,CASE WHEN $14='finished' THEN now() END) RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&plan.company)
    .bind(&plan.batch)
    .bind(&plan.group)
    .bind(plan.revision)
    .bind(step.sequence)
    .bind(step.position)
    .bind(&step.credential_ref)
    .bind(revision)
    .bind(plan.endpoint_version)
    .bind(plan.operation)
    .bind(&plan.route)
    .bind(&plan.destination)
    .bind(if finished.is_some() { "finished" } else { "claimed" })
    .bind(finished.map(|o| o.disposition.as_str()))
    .bind(finished.and_then(|o| o.code))
    .bind(finished.map(|o| o.reason.chars().take(500).collect::<String>()))
    .bind(finished.map(|_| 0i16))
    .bind(reserved as i64)
    .bind(if finished.is_some() { "none" } else { "pending" })
    .bind(&plan.request_id)
    .bind(&ctx.user)
    .fetch_one(&mut *ctx.tx)
    .await?)
}

/// Claim, send and finish one attempt. A step that cannot or must not send is recorded as
/// finished with zero requests.
async fn attempt(
    app: &App,
    headers: &HeaderMap,
    plan: &Plan,
    step: Step,
) -> Result<Disposition, Problem> {
    let mut ctx = scope(app, headers, None, "policy.manage").await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("model-key-group:{}", plan.endpoint))
        .execute(&mut *ctx.tx)
        .await?;
    let current: Option<i32> =
        sqlx::query_scalar("SELECT revision FROM model_key_groups WHERE id=$1::text::uuid")
            .bind(&plan.group)
            .fetch_optional(&mut *ctx.tx)
            .await?;
    let revision = credential_revision(&mut ctx.tx, &plan.company, &step.credential_ref).await?;
    let skip = if current != Some(plan.revision) {
        Some((
            Disposition::Skipped,
            "group_changed",
            format!(
                "The key group changed (now revision {}) after this batch was reviewed; nothing was sent with this reference.",
                current.unwrap_or(0)
            ),
        ))
    } else {
        step.skip
            .as_ref()
            .map(|(code, reason)| (Disposition::Skipped, *code, reason.clone()))
    };
    if let Some((d, code, reason)) = skip {
        let o = Outcome::unsent(d, code, reason);
        insert(&mut ctx, plan, &step, revision, Some(&o)).await?;
        ctx.tx.commit().await?;
        return Ok(d);
    }
    let key = match secrets::credential(
        app,
        &mut ctx,
        &plan.company,
        Some(&step.credential_ref),
        "the key group check",
    )
    .await
    {
        Ok(key) => key,
        Err(Problem::LifecycleConflict(reason) | Problem::NotReadyDetail(reason)) => {
            let o = Outcome::unsent(Disposition::Refused, "credential_unavailable", reason);
            insert(&mut ctx, plan, &step, revision, Some(&o)).await?;
            ctx.tx.commit().await?;
            return Ok(Disposition::Refused);
        }
        Err(e) => return Err(e),
    };
    // The claim: committed with its reservation and reference revision before any byte leaves.
    let attempt_id = insert(&mut ctx, plan, &step, revision, None).await?;
    ctx.tx.commit().await?;

    let outcome = match transmit(app, plan, key.as_ref()).await {
        None => Outcome::unsent(
            Disposition::Refused,
            "no_outbound_client",
            "This deployment has no outbound model client configured, so nothing was sent.",
        ),
        Some(w) if plan.operation == "discover" => discovered(&w),
        Some(w) => probed(&w, plan),
    };
    drop(key);

    let mut ctx = scope(app, headers, None, "policy.manage").await?;
    sqlx::query(
        "UPDATE model_key_attempts SET state='finished',disposition=$2,code=$3,reason=$4,requests_sent=$5,
           http_status=$6,latency_ms=$7,
           retry_after_until=CASE WHEN $8::bigint IS NULL THEN NULL ELSE now() + make_interval(secs => $8::bigint) END,
           observed_models=$9,settlement=$10,settled_micros=$11,prompt_tokens=$12,completion_tokens=$13,finished_at=now()
         WHERE id=$1::text::uuid AND state='claimed'",
    )
    .bind(&attempt_id)
    .bind(outcome.disposition.as_str())
    .bind(outcome.code)
    .bind(outcome.reason.chars().take(500).collect::<String>())
    .bind(i16::from(outcome.sent))
    .bind(outcome.http.map(|c| c as i16))
    .bind(outcome.latency.map(|l| l.min(i64::from(i32::MAX)) as i32))
    .bind(outcome.backoff.map(|s| s as i64))
    .bind(&outcome.models)
    .bind(outcome.settlement)
    .bind(outcome.settled.map(|n| n as i64))
    .bind(outcome.usage.map(|u| u.0.min(i32::MAX as u64) as i32))
    .bind(outcome.usage.map(|u| u.1.min(i32::MAX as u64) as i32))
    .execute(&mut *ctx.tx)
    .await?;
    ctx.tx.commit().await?;
    Ok(outcome.disposition)
}

/// Shared request hash of a batch, kept on the batch row so a key reused with another body is
/// refused even when the sender was lost before the idempotent answer was stored.
fn request_hash(tenant: &str, path: &str, body: &Value) -> String {
    let canonical = aicos_js_json::stringify::canonical(body);
    hex::encode(
        ring::digest::digest(
            &ring::digest::SHA256,
            format!("POST {tenant}:{}\n{canonical}", path.to_ascii_lowercase()).as_bytes(),
        )
        .as_ref(),
    )
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, endpoint)): Path<(String, String)>,
    req: Request,
) -> Response {
    run(&app, &id, &company, &endpoint, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn run(
    app: &App,
    id: &RequestId,
    company: &str,
    endpoint: &str,
    req: Request,
) -> Result<Response, Problem> {
    let headers = req.headers().clone();
    let mut ctx = scope(app, &headers, None, "policy.manage").await?;
    let company = uuid_param("companyId", company)?;
    let endpoint_id = uuid_param("endpointId", endpoint)?;
    let (input, canonical) = input_data(&req)?;
    let key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
        .ok_or_else(|| {
            Problem::InvalidInput(
                "An Idempotency-Key is required: it claims this logical call before anything is sent.",
                json!([issue("Idempotency-Key", "required")]),
            )
        })?;
    let path = req.uri().path().to_owned();
    let idem = crate::idempotency::PostKey::new(
        &headers,
        &ctx.user,
        Some(&ctx.tenant),
        &path,
        &canonical,
    )?;
    let held = idem
        .hold(
            &app.db,
            "A check with this Idempotency-Key is still in progress. Try again shortly to see its result.",
        )
        .await?;
    if let Some((code, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((code, Entity(body)).into_response());
    }
    ensure_company(&mut ctx.tx, &company).await?;
    let hash = request_hash(&ctx.tenant, &path, &canonical);
    // A logical call claimed earlier with this key whose answer was never stored (lost reply or
    // process loss): report its recorded state; never send again.
    let earlier: Option<(String, String)> = sqlx::query_as(
        "SELECT id::text,request_hash FROM model_key_batches WHERE created_by=$1::text::uuid AND idempotency_key=$2",
    )
    .bind(&ctx.user)
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((batch, stored)) = earlier {
        if stored != hash {
            return Err(Problem::KeyReuse);
        }
        let body = batch_body(&mut ctx.tx, &company, &batch).await?;
        ctx.tx.commit().await?;
        return Ok((StatusCode::OK, Entity(body)).into_response());
    }

    let e = endpoints(&mut ctx.tx, &company, Some(&endpoint_id))
        .await?
        .into_iter()
        .next()
        .ok_or(Problem::Missing)?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("model-key-group:{endpoint_id}"))
        .execute(&mut *ctx.tx)
        .await?;
    let g = group(&mut ctx.tx, &company, &endpoint_id)
        .await?
        .ok_or_else(|| {
            Problem::LifecycleConflict(
                "This endpoint has no key group; add references first. Its single credential path is unchanged."
                    .into(),
            )
        })?;
    let policy = runtime_config::policy(&mut ctx.tx, &company).await?;
    let policy_version = policy["version"].as_i64().unwrap_or(0) as i32;
    if g.revision != input.group_revision {
        return Err(Problem::PreconditionFailed(
            "The key group changed since you reviewed it. Reload, review the references and send again.",
            Some(g.revision),
        ));
    }
    if e.version != input.endpoint_version {
        return Err(Problem::PreconditionFailed(
            "The endpoint changed since you reviewed it (destination, price, credential or retention). Reload and review again.",
            Some(e.version),
        ));
    }
    if policy_version != input.policy_version {
        return Err(Problem::PreconditionFailed(
            "The execution policy changed since you reviewed it. Reload and review again.",
            Some(policy_version),
        ));
    }
    let discover = input.kind == Kind::Discover;
    let url = crate::resources::model_capabilities::endpoint_url(
        &e.base_url,
        if discover { "models" } else { "chat/completions" },
    )
    .ok_or_else(|| {
        Problem::LifecycleConflict(
            "The endpoint's destination is not one model calls may be sent to (scheme, port or address), so nothing was sent."
                .into(),
        )
    })?;
    if !app.loopback_models && crate::resources::model_capabilities::is_loopback(&url) {
        return Err(Problem::LifecycleConflict(
            "Loopback model endpoints are disabled on this deployment, so nothing was sent.".into(),
        ));
    }
    let destination = crate::resources::model_capabilities::destination_origin(&url);
    let rates = e.rates();
    let route = input.model.as_deref().map(|m| e.route(m));
    let (store, body, per_probe) = match input.model.as_deref() {
        None => (false, None, 0),
        Some(model) => {
            let route = route.as_deref().unwrap_or("");
            if !allowed_routes(&policy).iter().any(|r| r == route) {
                return Err(Problem::LifecycleConflict(format!(
                    "Execution policy version {policy_version} does not allow {route}; a key group never widens what may be called. Nothing was sent."
                )));
            }
            if e.store && !e.consented() {
                return Err(Problem::LifecycleConflict(
                    "Stored completions are on without a current acknowledgement for this destination; acknowledge retention on the endpoint first. Nothing was sent."
                        .into(),
                ));
            }
            let body =
                capability::probe_body(capability::COMPATIBLE, model, Operation::Chat, e.store)
                    .ok_or(Problem::Internal)?;
            (
                e.store,
                Some(body),
                capability::max_charge(model, Operation::Chat, rates.0, rates.1),
            )
        }
    };

    // Which references this batch uses, in group order. A rotating call uses the same selection
    // hook worker callers use.
    let rotation = if input.kind == Kind::Rotate {
        ordered_references(&mut ctx.tx, &company, &endpoint_id)
            .await?
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let latest = latest_attempts(&mut ctx.tx, &g.id).await?;
    let now = now_epoch(&mut ctx.tx).await?;
    let member = |m: &MemberRow| key_group::Member {
        position: m.position as u8,
        enabled: m.enabled,
        backoff_until: latest.get(&m.credential_ref).and_then(|(_, b)| *b),
    };
    let mut steps: Vec<Step> = Vec::new();
    let mut push = |m: &MemberRow, skip: Option<(&'static str, String)>| {
        steps.push(Step {
            sequence: steps.len() as i16 + 1,
            position: m.position,
            credential_ref: m.credential_ref.clone(),
            skip,
        })
    };
    match input.kind {
        Kind::TestOne | Kind::Discover => {
            let chosen = match input.position {
                Some(p) => g.members.iter().find(|m| m.position == p).ok_or_else(|| {
                    Problem::InvalidInput(
                        "No reference has that position in the reviewed group.",
                        json!([issue("position", "not a position of the group")]),
                    )
                })?,
                None => {
                    let order =
                        key_group::order(&g.members.iter().map(member).collect::<Vec<_>>(), now);
                    let first = order.first().ok_or_else(|| {
                        Problem::LifecycleConflict(
                            "No reference can be used now: every member is disabled or in a rate-limit backoff. Nothing was sent."
                                .into(),
                        )
                    })?;
                    g.members
                        .iter()
                        .find(|m| m.position == i16::from(*first))
                        .ok_or(Problem::Internal)?
                }
            };
            if key_group::excluded(&member(chosen), now) == Some("rate_limit_backoff") {
                return Err(Problem::LifecycleConflict(format!(
                    "{} is in a rate-limit backoff; nothing was sent. Try again after its backoff ends.",
                    chosen.credential_ref
                )));
            }
            push(chosen, None);
        }
        Kind::TestAll => {
            for m in &g.members {
                let skip = key_group::excluded(&member(m), now).map(|why| {
                    (
                        why,
                        if why == "disabled" {
                            "The reference is disabled in the reviewed group; nothing was sent with it."
                                .to_owned()
                        } else {
                            "The reference is in a rate-limit backoff; nothing was sent with it."
                                .to_owned()
                        },
                    )
                });
                push(m, skip);
            }
        }
        Kind::Rotate => {
            for r in &rotation {
                if let Some(m) = g.members.iter().find(|m| {
                    m.position == r.position
                        && m.credential_ref == r.credential_ref
                        && (r.group_id.as_str(), r.group_revision) == (g.id.as_str(), g.revision)
                }) {
                    push(m, None);
                }
            }
            if steps.is_empty() {
                return Err(Problem::LifecycleConflict(
                    "No reference can be used now: every member is disabled or in a rate-limit backoff. Nothing was sent."
                        .into(),
                ));
            }
        }
    }
    let probes = steps.iter().filter(|s| s.skip.is_none()).count();
    let total = approved_total(input.kind, per_probe, probes);
    if per_probe > MAX_TOTAL || total > MAX_TOTAL {
        return Err(Problem::LifecycleConflict(format!(
            "The maximum charge of this batch ({total} microdollars) is above the {MAX_TOTAL} microdollar ceiling of one reviewed batch, so nothing was sent."
        )));
    }
    if total != input.max_total {
        return Err(Problem::PreconditionFailed(
            "The total maximum charge of this batch changed since you approved it (price, model, enabled references or backoff). Reload, review the new total and send again.",
            None,
        ));
    }
    let busy: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM model_key_batches WHERE group_id=$1::text::uuid AND finished_at IS NULL
           AND created_at > now() - make_interval(secs => 240))",
    )
    .bind(&g.id)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if busy {
        return Err(Problem::ResourceConflict(
            "Another check of this key group is in progress. Wait for it to finish, then reload.",
        ));
    }
    // The logical call is claimed under this key before anything is transmitted.
    let concurrency: i16 = if input.kind == Kind::TestAll {
        key_group::MAX_CONCURRENCY as i16
    } else {
        1
    };
    let batch: String = sqlx::query_scalar(
        "INSERT INTO model_key_batches(tenant_id,company_id,group_id,group_revision,endpoint_id,endpoint_version,policy_version,
           kind,operation,route,destination,store_requested,max_concurrency,approved_total_micros,idempotency_key,request_hash,
           request_id,created_by)
         VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::uuid,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
           $17::text::uuid,$18::text::uuid) RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&g.id)
    .bind(g.revision)
    .bind(&e.id)
    .bind(e.version)
    .bind(policy_version)
    .bind(input.kind.as_str())
    .bind(if discover { "discover" } else { "chat" })
    .bind(&route)
    .bind(&destination)
    .bind(store)
    .bind(concurrency)
    .bind(total as i64)
    .bind(&key)
    .bind(&hash)
    .bind(&id.0)
    .bind(&ctx.user)
    .fetch_one(&mut *ctx.tx)
    .await?;
    ctx.tx.commit().await?;

    let plan = Plan {
        batch: batch.clone(),
        company: company.clone(),
        endpoint: endpoint_id.clone(),
        group: g.id.clone(),
        revision: g.revision,
        endpoint_version: e.version,
        operation: if discover { "discover" } else { "chat" },
        route: route.clone(),
        destination,
        url,
        body,
        rates,
        reserved: per_probe,
        request_id: id.0.clone(),
    };
    let result = match input.kind {
        Kind::TestAll => {
            let outcomes: Vec<Result<Disposition, Problem>> = futures_util::stream::iter(steps)
                .map(|s| attempt(app, &headers, &plan, s))
                .buffered(key_group::MAX_CONCURRENCY)
                .collect()
                .await;
            for o in outcomes {
                o?;
            }
            "completed"
        }
        Kind::Rotate => {
            let mut result = "exhausted";
            for s in steps {
                let d = attempt(app, &headers, &plan, s).await?;
                if d == Disposition::Ok {
                    result = "completed";
                    break;
                }
                if !d.advances() {
                    // A non-definitive outcome: no second billable call for this logical call.
                    result = "stopped";
                    break;
                }
            }
            result
        }
        Kind::TestOne | Kind::Discover => {
            for s in steps {
                attempt(app, &headers, &plan, s).await?;
            }
            "completed"
        }
    };

    let mut ctx = scope(app, &headers, None, "policy.manage").await?;
    sqlx::query(
        "UPDATE model_key_batches SET result=$2,finished_at=now() WHERE id=$1::text::uuid AND finished_at IS NULL",
    )
    .bind(&batch)
    .bind(result)
    .execute(&mut *ctx.tx)
    .await?;
    let body = batch_body(&mut ctx.tx, &company, &batch).await?;
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &batch,
        kind: "model_key_batch",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "model_key_batch.finished",
        "ModelKeyBatchFinished",
        // References, positions and dispositions only: never a secret value.
        json!({"companyId":company,"endpointId":endpoint_id,"groupId":g.id,"groupRevision":g.revision,
            "kind":input.kind.as_str(),"route":route,"result":result,"approvedTotalMicros":total,
            "attempts":body["attempts"].as_array().map(|a| a.iter().map(|x| json!({
                "position":x["position"],"credentialRef":x["credentialRef"],"disposition":x["disposition"],
                "requestsSent":x["requestsSent"],"settlement":x["cost"]["settlement"]})).collect::<Vec<_>>())}),
        json!({"companyId":company,"batchId":batch,"result":result}),
    )
    .await?;
    idem.store(&mut ctx.tx, &body).await?;
    ctx.tx.commit().await?;
    if let Some(held) = held {
        let _ = held.commit().await;
    }
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wire(status: u16, body: &str) -> Wire {
        Wire {
            sent: true,
            deadline: false,
            transport: false,
            status: Some(status),
            retry_after: Some("5".into()),
            body: Some(body.as_bytes().to_vec()),
            complete: true,
            latency: Some(3),
        }
    }

    fn plan(rates: (u64, u64), reserved: u64) -> Plan {
        Plan {
            batch: String::new(),
            company: String::new(),
            endpoint: String::new(),
            group: String::new(),
            revision: 1,
            endpoint_version: 1,
            operation: "chat",
            route: Some("openai-compatible:a:m".into()),
            destination: "http://127.0.0.1:1".into(),
            url: "http://127.0.0.1:1/v1/chat/completions".parse().unwrap(),
            body: None,
            rates,
            reserved,
            request_id: String::new(),
        }
    }

    const OK: &str = r#"{"choices":[{"message":{"content":"ready"}}],"usage":{"prompt_tokens":10,"completion_tokens":2}}"#;

    #[test]
    fn totals() {
        assert_eq!(approved_total(Kind::Discover, 99, 3), 0);
        assert_eq!(approved_total(Kind::TestOne, 99, 1), 99);
        assert_eq!(approved_total(Kind::Rotate, 99, 3), 99);
        assert_eq!(approved_total(Kind::TestAll, 99, 3), 297);
    }

    #[test]
    fn probe_outcomes_and_charge() {
        let o = probed(&wire(200, OK), &plan((1000, 1000), 500));
        assert_eq!(o.disposition, Disposition::Ok);
        assert_eq!((o.settlement, o.settled), ("settled", Some(12)));
        let o = probed(&wire(200, OK), &plan((0, 0), 0));
        assert_eq!((o.settlement, o.settled), ("free", Some(0)));
        let o = probed(&wire(401, ""), &plan((1000, 1000), 500));
        assert_eq!(
            (o.disposition, o.settlement),
            (Disposition::InvalidCredential, "none")
        );
        assert!(o.disposition.advances());
        let o = probed(&wire(429, ""), &plan((1000, 1000), 500));
        assert_eq!(
            (o.disposition, o.backoff),
            (Disposition::RateLimited, Some(5))
        );
        let o = probed(&wire(503, ""), &plan((1000, 1000), 500));
        assert_eq!(
            (o.disposition, o.settlement),
            (Disposition::Ambiguous, "ambiguous")
        );
        assert!(!o.disposition.advances());
        let mut w = wire(200, "");
        w.deadline = true;
        w.status = None;
        let o = probed(&w, &plan((1000, 1000), 500));
        assert_eq!(
            (o.disposition, o.settlement),
            (Disposition::Ambiguous, "ambiguous")
        );
        let mut w = wire(200, "");
        w.sent = false;
        w.transport = true;
        let o = probed(&w, &plan((1000, 1000), 500));
        assert_eq!(
            (o.disposition, o.settlement, o.sent),
            (Disposition::Unreachable, "none", false)
        );
        // Usage beyond the reservation is never settled at a guess.
        let o = probed(&wire(200, OK), &plan((1000, 1000), 5));
        assert_eq!(
            (o.disposition, o.settlement),
            (Disposition::Failed, "ambiguous")
        );
    }

    #[test]
    fn discovery_outcomes() {
        let o = discovered(&wire(200, r#"{"data":[{"id":"b"},{"id":"a"}]}"#));
        assert_eq!(o.disposition, Disposition::Ok);
        assert_eq!(o.models, Some(vec!["a".to_owned(), "b".to_owned()]));
        assert_eq!((o.settlement, o.settled), ("free", Some(0)));
        assert_eq!(
            discovered(&wire(404, "")).disposition,
            Disposition::Unsupported
        );
        assert_eq!(
            discovered(&wire(200, "{}")).disposition,
            Disposition::Unsupported
        );
        assert_eq!(
            discovered(&wire(401, "")).disposition,
            Disposition::InvalidCredential
        );
    }

    #[test]
    fn request_hash_is_stable_and_body_bound() {
        let a = request_hash("t", "/X", &json!({"a":1,"b":2}));
        assert_eq!(a, request_hash("t", "/x", &json!({"b":2,"a":1})));
        assert_ne!(a, request_hash("t", "/x", &json!({"a":1,"b":3})));
        assert_eq!(a.len(), 64);
    }
}
