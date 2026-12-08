//! ADR-0225 (Cowork 08): model routes qualified by named model and capability.
//!
//! `GET  /v1/companies/{company_id}/model-capabilities` — every route of the company (allowed by
//!   policy, used by an employee, declared or observed) with its family adapter, configuration,
//!   price, current declaration and, per operation, the latest qualification observation matched
//!   again to the current revisions. Configured, reachable, qualified and eligible are separate.
//! `POST /v1/companies/{company_id}/model-capabilities` — owner/admin (`policy.manage`) declares
//!   one route's modalities, reasoning values and context limit as a new immutable revision.
//! `POST /v1/companies/{company_id}/model-qualifications` — owner/admin qualifies one operation of
//!   one route: decide everything before sending (policy, endpoint, destination, location,
//!   retention, data class, maximum charge), then at most one bounded request, recorded as an
//!   immutable observation with its reserved maximum and settled usage kept apart.
//!
//! `reasoning_levels` is the read-only resolver other slices (05b picker defaults, 06 skills) use.
use super::*;
use crate::tenants::{issue, type_name};
use aicos_models::capability::{self, OPERATIONS, Operation};
use axum::{
    Router,
    extract::Request,
    routing::{get, post},
};

mod declare;
mod qualify;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/model-capabilities",
            get(list).post(declare::create),
        )
        .route(
            "/v1/companies/{company_id}/model-qualifications",
            post(qualify::create),
        )
}

/// The deployment's Ollama server, as the platform worker and the 07a check resolve it.
fn ollama_base() -> Option<url::Url> {
    std::env::var("OLLAMA_URL")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "http://127.0.0.1:11434".into())
        .parse::<url::Url>()
        .ok()
}

fn loopback(url: &url::Url) -> bool {
    let host = url
        .host_str()
        .unwrap_or("")
        .trim_matches(&['[', ']'][..])
        .to_ascii_lowercase();
    host == "localhost"
        || host.ends_with(".localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback() || ip.is_unspecified())
}

/// The completion URL a run call of this route goes to, by the platform worker's rules; None when
/// the worker would refuse the destination.
fn call_url(route: &str, endpoint: Option<&Endpoint>) -> Option<url::Url> {
    if route.starts_with("ollama:") {
        return ollama_base()
            .and_then(|u| u.join("/api/chat").ok())
            .filter(aicos_outbound::fetch_url_allowed);
    }
    endpoint_url(&endpoint?.base_url, "chat/completions")
}

/// A URL under a configured endpoint's base URL, by the platform worker's destination rules; None
/// when the worker would refuse it. Shared with Cowork 08b's key-group discovery and probes.
pub(crate) fn endpoint_url(base_url: &str, path: &str) -> Option<url::Url> {
    let base = base_url.trim_end_matches('/');
    let url = url::Url::parse(&format!("{base}/{path}")).ok()?;
    let plain_loopback = base.starts_with("http://") && loopback(&url);
    ((base.starts_with("https://") || plain_loopback)
        && !base.chars().any(char::is_whitespace)
        && url.query().is_none()
        && url.fragment().is_none()
        && aicos_outbound::fetch_url_allowed(&url))
    .then_some(url)
}

/// Whether a destination is a loopback host (refused unless the deployment allows loopback models).
pub(crate) fn is_loopback(url: &url::Url) -> bool {
    loopback(url)
}

/// `scheme://host[:port]` of a destination, as observations record it.
pub(crate) fn destination_origin(url: &url::Url) -> String {
    origin(url)
}

/// Cowork 08b: whether each named route is allowed, declared, qualified and eligible now, exactly
/// as the capability list computes it. Discovery never changes any of these facts.
pub(crate) async fn route_facts(
    tx: &mut Tx,
    company: &str,
    routes: &[String],
) -> Result<HashMap<String, Value>, Problem> {
    let s = snapshot(tx, company).await?;
    let (latest, _) = observations(tx, company).await?;
    Ok(routes
        .iter()
        .map(|r| {
            let v = route_view(&s, r, &latest, &[]);
            (
                r.clone(),
                json!({"allowed": v["policy"]["allowed"], "declared": v["declaration"].is_object(),
                    "qualifiedOperations": v["facts"]["qualified"]["operations"],
                    "eligibleOperations": v["facts"]["eligible"]["operations"]}),
            )
        })
        .collect())
}

fn origin(url: &url::Url) -> String {
    url.origin().ascii_serialization()
}

#[derive(Clone)]
struct Endpoint {
    id: String,
    alias: String,
    version: i32,
    base_url: String,
    credential_ref: Option<String>,
    credential_revision: Option<i32>,
    prompt_rate: i32,
    completion_rate: i32,
    store: bool,
    marker: Option<String>,
}

#[derive(Clone)]
struct Declaration {
    revision: i32,
    modalities: Vec<String>,
    reasoning: Option<Vec<String>>,
    body: Value,
}

/// Everything about a company's routes that is true now, read in one transaction.
struct Snapshot {
    policy_version: i32,
    allowed: Vec<String>,
    agent_routes: Vec<String>,
    endpoints: HashMap<String, Endpoint>,
    declarations: HashMap<String, Declaration>,
}

async fn credential_revision(
    tx: &mut Tx,
    company: &str,
    reference: Option<&str>,
) -> Result<Option<i32>, Problem> {
    let Some(name) = reference.and_then(|r| r.strip_prefix("vault:")) else {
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

const DECLARATION: &str = "SELECT DISTINCT ON (route) route,revision,input_modalities,reasoning_levels,json_build_object(
    'route',route,'revision',revision,'inputModalities',input_modalities,'reasoningLevels',reasoning_levels,
    'contextLimit',CASE WHEN context_limit_tokens IS NULL THEN json_build_object('state','unknown')
      ELSE json_build_object('state','declared','tokens',context_limit_tokens) END,
    'declaredBy',declared_by,'declaredAt',to_char(declared_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))::text AS body
  FROM model_capability_declarations WHERE company_id=$1::text::uuid AND ($2::text IS NULL OR route=$2)
  ORDER BY route,revision DESC";

async fn declarations(
    tx: &mut Tx,
    company: &str,
    route: Option<&str>,
) -> Result<HashMap<String, Declaration>, Problem> {
    sqlx::query(DECLARATION)
        .bind(company)
        .bind(route)
        .fetch_all(&mut **tx)
        .await?
        .into_iter()
        .map(|r| {
            Ok((
                r.try_get::<String, _>("route")?,
                Declaration {
                    revision: r.try_get("revision")?,
                    modalities: r.try_get("input_modalities")?,
                    reasoning: r.try_get("reasoning_levels")?,
                    body: parse_json(r.try_get("body")?)?,
                },
            ))
        })
        .collect()
}

fn parse_json(raw: String) -> Result<Value, Problem> {
    serde_json::from_str(&raw).map_err(|_| Problem::Internal)
}

async fn snapshot(tx: &mut Tx, company: &str) -> Result<Snapshot, Problem> {
    let policy = runtime_config::policy(tx, company).await?;
    let allowed = policy["allowedModelRoutes"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let agent_routes: Vec<Vec<String>> =
        sqlx::query_scalar("SELECT model_routes FROM agents WHERE company_id=$1::text::uuid")
            .bind(company)
            .fetch_all(&mut **tx)
            .await?;
    let rows = sqlx::query(
        "SELECT id::text AS id,alias,version,base_url,credential_ref,price_per_1k_prompt_micros AS pr,
           price_per_1k_completion_micros AS cr,store_completions,retention_ack_base_url
         FROM model_endpoints WHERE company_id=$1::text::uuid",
    )
    .bind(company)
    .fetch_all(&mut **tx)
    .await?;
    let mut endpoints = HashMap::new();
    for r in rows {
        let credential_ref: Option<String> = r.try_get("credential_ref")?;
        let e = Endpoint {
            id: r.try_get("id")?,
            alias: r.try_get("alias")?,
            version: r.try_get("version")?,
            base_url: r.try_get("base_url")?,
            credential_revision: credential_revision(tx, company, credential_ref.as_deref())
                .await?,
            credential_ref,
            prompt_rate: r.try_get("pr")?,
            completion_rate: r.try_get("cr")?,
            store: r.try_get("store_completions")?,
            marker: r.try_get("retention_ack_base_url")?,
        };
        endpoints.insert(e.alias.clone(), e);
    }
    Ok(Snapshot {
        policy_version: policy["version"].as_i64().unwrap_or(0) as i32,
        allowed,
        agent_routes: agent_routes.into_iter().flatten().collect(),
        endpoints,
        declarations: declarations(tx, company, None).await?,
    })
}

impl Snapshot {
    fn endpoint(&self, route: &str) -> Option<&Endpoint> {
        crate::resources::readiness::routes::endpoint_alias(route)
            .and_then(|alias| self.endpoints.get(alias))
    }
    /// What a call of this route is charged per 1k tokens (07a's price shape plus its unit).
    fn price(&self, route: &str) -> Value {
        if route.starts_with("ollama:") {
            return json!({"kind":"zero","local":true});
        }
        match self.endpoint(route) {
            Some(e) if e.prompt_rate == 0 && e.completion_rate == 0 => {
                json!({"kind":"zero","local":false})
            }
            Some(e) => json!({"kind":"configured","unit":"microdollarsPer1kTokens",
                "promptPer1kMicros":e.prompt_rate,"completionPer1kMicros":e.completion_rate}),
            None => json!({"kind":"unknown"}),
        }
    }
    fn rates(&self, route: &str) -> Option<(u64, u64)> {
        if route.starts_with("ollama:") {
            return Some((0, 0));
        }
        self.endpoint(route)
            .map(|e| (e.prompt_rate as u64, e.completion_rate as u64))
    }
    /// The revisions a qualification of this route is keyed to now.
    fn keys(&self, route: &str) -> Value {
        let e = self.endpoint(route);
        json!({
            "endpointId": e.map(|e| &e.id),
            "endpointVersion": e.map(|e| e.version),
            "credentialRef": e.and_then(|e| e.credential_ref.as_ref()),
            "credentialRevision": e.and_then(|e| e.credential_revision),
            "adapterVersion": capability::family(route).map(|f| f.adapter),
            "declarationRevision": self.declarations.get(route).map(|d| d.revision),
        })
    }
}

/// Why an observation no longer qualifies the route as configured now; None when it still does.
/// Policy is not a key: a policy change decides eligibility and leaves the evidence current.
fn stale_reason(observation: &Value, now: &Value) -> Option<&'static str> {
    let checked = &observation["checked"];
    if observation["location"]["kind"] != "platform" {
        return Some("It was not made from the platform worker.");
    }
    if checked["endpointId"] != now["endpointId"] {
        return Some("The route's endpoint was replaced after this check.");
    }
    if checked["endpointVersion"] != now["endpointVersion"] {
        return Some("The model endpoint changed after this check.");
    }
    if checked["credentialRef"] != now["credentialRef"]
        || checked["credentialRevision"] != now["credentialRevision"]
    {
        return Some("The credential changed after this check.");
    }
    if checked["adapterVersion"] != now["adapterVersion"] {
        return Some("The family adapter changed after this check.");
    }
    if checked["declarationRevision"] != now["declarationRevision"] {
        return Some("The capability declaration changed after this check.");
    }
    None
}

macro_rules! observation {
    () => {
        "json_build_object('id',o.id,'companyId',o.company_id,'route',o.route,'operation',o.operation,
  'reasoning',o.reasoning,
  'location',CASE WHEN o.location='platform' THEN json_build_object('kind','platform')
    ELSE json_build_object('kind','workerPool','workerPoolId',o.worker_pool_id) END,
  'checked',json_build_object('declarationRevision',o.declaration_revision,'endpointId',o.endpoint_id,
    'endpointVersion',o.endpoint_version,'adapterProtocol',o.adapter_protocol,'adapterVersion',o.adapter_version,
    'credentialRef',o.credential_ref,'credentialRevision',o.credential_revision,'policyVersion',o.policy_version),
  'destination',o.destination,
  'outcome',json_build_object('status',o.outcome,'code',o.code,'reason',o.reason),
  'requestsSent',o.requests_sent,'storeRequested',o.store_requested,'httpStatus',o.http_status,'latencyMs',o.latency_ms,
  'cost',json_build_object('unit','microdollars',
    'configuredPer1k',CASE WHEN o.price_prompt_per1k_micros IS NULL THEN NULL
      ELSE json_build_object('promptMicros',o.price_prompt_per1k_micros,'completionMicros',o.price_completion_per1k_micros) END,
    'reservedMaxMicros',o.reserved_max_micros,'settlement',o.settlement,'settledMicros',o.settled_micros),
  'usage',CASE WHEN o.prompt_tokens IS NULL THEN NULL
    ELSE json_build_object('promptTokens',o.prompt_tokens,'completionTokens',o.completion_tokens) END,
  'toolCallObserved',o.tool_call_observed,'evidenceRef',o.request_id,'observedBy',o.observed_by,
  'observedAt',to_char(o.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))::text"
    };
}

async fn observation(tx: &mut Tx, id: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(concat!(
        "SELECT ",
        observation!(),
        " FROM model_qualification_observations o WHERE o.id=$1::text::uuid"
    ))
    .bind(id)
    .fetch_one(&mut **tx)
    .await?;
    parse_json(raw)
}

/// Latest observation per route and operation, and the ten latest per route.
async fn observations(
    tx: &mut Tx,
    company: &str,
) -> Result<
    (
        HashMap<(String, String), Value>,
        HashMap<String, Vec<Value>>,
    ),
    Problem,
> {
    let latest: Vec<String> = sqlx::query_scalar(concat!(
        "SELECT DISTINCT ON (o.route,o.operation) ",
        observation!(),
        " FROM model_qualification_observations o
         WHERE o.company_id=$1::text::uuid AND o.location='platform' ORDER BY o.route,o.operation,o.observed_at DESC,o.id"
    ))
    .bind(company)
    .fetch_all(&mut **tx)
    .await?;
    let mut by_op = HashMap::new();
    for raw in latest {
        let v = parse_json(raw)?;
        by_op.insert(
            (
                v["route"].as_str().unwrap_or("").to_owned(),
                v["operation"].as_str().unwrap_or("").to_owned(),
            ),
            v,
        );
    }
    let recent: Vec<String> = sqlx::query_scalar(concat!(
        "SELECT body FROM (SELECT ",
        observation!(),
        " AS body,row_number() OVER (PARTITION BY o.route ORDER BY o.observed_at DESC,o.id) AS n,
           o.observed_at,o.id FROM model_qualification_observations o WHERE o.company_id=$1::text::uuid) r
         WHERE n<=10 ORDER BY observed_at DESC,id"
    ))
    .bind(company)
    .fetch_all(&mut **tx)
    .await?;
    let mut history: HashMap<String, Vec<Value>> = HashMap::new();
    for raw in recent {
        let v = parse_json(raw)?;
        history
            .entry(v["route"].as_str().unwrap_or("").to_owned())
            .or_default()
            .push(v);
    }
    Ok((by_op, history))
}

/// What one route can do now: per operation, whether it is qualified (a current observation of
/// that exact operation), whether it is eligible (qualified, configured and allowed by policy),
/// and what a qualification call would cost and where it would go.
fn route_view(
    s: &Snapshot,
    route: &str,
    latest: &HashMap<(String, String), Value>,
    history: &[Value],
) -> Value {
    let family = capability::family(route);
    let endpoint = s.endpoint(route);
    let allowed = s.allowed.iter().any(|r| r == route);
    let configured = match family {
        None => {
            json!({"state":"noAdapter","reason":"This build has no adapter for the route's provider family, so nothing is sent to it."})
        }
        Some(f) if f.prefix == "openai-compatible" && endpoint.is_none() => json!({
            "state":"notConfigured",
            "reason":format!("No model endpoint named {} is configured for this company.",
                crate::resources::readiness::routes::endpoint_alias(route).unwrap_or(""))}),
        Some(_) => json!({"state":"configured","reason":null}),
    };
    let now = s.keys(route);
    let declaration = s.declarations.get(route);
    let destination = call_url(route, endpoint).map(|u| origin(&u));
    let model = capability::model_name(route).unwrap_or("");
    let rates = s.rates(route);
    let mut reachable = json!({"state":"unknown","checkedAt":null});
    let mut operations = Vec::new();
    for op in OPERATIONS {
        let last = latest.get(&(route.to_owned(), op.as_str().to_owned()));
        let stale = last.and_then(|o| stale_reason(o, &now));
        let current = last.is_some() && stale.is_none();
        let qualified = current && last.is_some_and(|o| o["outcome"]["status"] == "qualified");
        let declared = op.modality() == "text"
            || declaration.is_some_and(|d| d.modalities.iter().any(|m| m == op.modality()));
        let eligible = qualified && allowed && configured["state"] == "configured" && declared;
        let why = if eligible {
            None
        } else if !qualified {
            Some("Not yet qualified for the current configuration.")
        } else if !allowed {
            Some("Qualified, but the execution policy does not allow this route.")
        } else {
            Some("Qualified, but the route is not configured.")
        };
        if let Some(o) = last.filter(|_| current)
            && o["requestsSent"] == 1
        {
            let answered = o["httpStatus"].is_number();
            if answered || reachable["state"] == "unknown" {
                reachable = json!({"state": if answered {"reachable"} else {"unreachable"},
                    "checkedAt": o["observedAt"]});
            }
        }
        let max = match (rates, op.sendable()) {
            (Some((p, c)), true) => json!(capability::max_charge(model, op, p, c)),
            _ => Value::Null,
        };
        operations.push(json!({
            "operation": op.as_str(),
            "modality": op.modality(),
            "sendable": op.sendable() && family.is_some(),
            "quote": {"destination": destination, "location": {"kind":"platform"},
                "maxChargeMicros": max, "requestsAtMost": 1,
                "outputTokenBound": capability::OUTPUT_BOUND},
            "latest": last,
            "current": current,
            "staleReason": stale,
            "qualified": qualified,
            "eligible": eligible,
            "eligibilityReason": why,
        }));
    }
    let qualified_ops: Vec<&str> = operations
        .iter()
        .filter(|o| o["qualified"] == true)
        .filter_map(|o| o["operation"].as_str())
        .collect();
    let eligible_ops: Vec<&str> = operations
        .iter()
        .filter(|o| o["eligible"] == true)
        .filter_map(|o| o["operation"].as_str())
        .collect();
    json!({
        "route": route,
        "model": model,
        "family": family.map(|f| json!({"provider":f.prefix,"protocol":f.protocol,
            "adapterVersion":f.adapter,"location":f.location})),
        "endpoint": endpoint.map(|e| json!({"id":e.id,"alias":e.alias,"version":e.version,
            "destination":destination,"credentialRef":e.credential_ref,
            "credentialRevision":e.credential_revision,
            "retention": if e.store && e.marker.as_deref() == Some(e.base_url.as_str()) {"acknowledged"} else {"off"}})),
        "policy": {"allowed": allowed, "policyVersion": s.policy_version},
        "price": s.price(route),
        "declaration": declaration.map(|d| d.body.clone()),
        "facts": {
            "configured": configured,
            "reachable": reachable,
            "qualified": {"operations": qualified_ops},
            "eligible": {"operations": eligible_ops},
        },
        "operations": operations,
        "history": history,
    })
}

async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let company = uuid_param("companyId", &company)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let s = snapshot(&mut ctx.tx, &company).await?;
        let (latest, history) = observations(&mut ctx.tx, &company).await?;
        ctx.tx.commit().await?;
        let mut routes: Vec<&str> = s
            .allowed
            .iter()
            .chain(&s.agent_routes)
            .map(String::as_str)
            .chain(s.declarations.keys().map(String::as_str))
            .chain(history.keys().map(String::as_str))
            .collect();
        routes.sort_unstable();
        routes.dedup();
        let items: Vec<Value> = routes
            .into_iter()
            .take(500)
            .map(|r| route_view(&s, r, &latest, history.get(r).map_or(&[], Vec::as_slice)))
            .collect();
        let tracked: Vec<Value> = capability::TRACKED
            .iter()
            .map(|(id, label)| json!({"family":id,"label":label,"state":"notYetQualified"}))
            .collect();
        Ok::<_, Problem>(
            Entity(json!({"companyId":company,"policyVersion":s.policy_version,
                "items":items,"trackedFamilies":tracked}))
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// Read-only resolver for other slices (05b picker defaults, 06 skills): the reasoning values the
/// route can actually be sent with now. None while the route declares nothing about reasoning
/// (unknown). Otherwise the declared values that a current, eligible qualification observed; no
/// adapter sends a reasoning control in this build, so that is empty until one does.
pub(crate) async fn reasoning_levels(
    tx: &mut Tx,
    company: &str,
    route: &str,
) -> Result<Option<Vec<String>>, Problem> {
    let declared = declarations(tx, company, Some(route)).await?;
    let Some(levels) = declared.get(route).and_then(|d| d.reasoning.clone()) else {
        return Ok(None);
    };
    let observed: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT reasoning FROM model_qualification_observations
         WHERE company_id=$1::text::uuid AND route=$2 AND outcome='qualified' AND reasoning IS NOT NULL
           AND declaration_revision=$3",
    )
    .bind(company)
    .bind(route)
    .bind(declared[route].revision)
    .fetch_all(&mut **tx)
    .await?;
    Ok(Some(
        levels
            .into_iter()
            .filter(|l| observed.contains(l))
            .collect(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obs(location: &str) -> Value {
        json!({"location":{"kind":location},"checked":{"endpointId":"e","endpointVersion":2,
            "credentialRef":"vault:K","credentialRevision":1,"adapterVersion":"openai-compatible-chat@1",
            "declarationRevision":3,"policyVersion":4}})
    }

    #[test]
    fn drift_invalidates_but_policy_does_not() {
        let mut now = json!({"endpointId":"e","endpointVersion":2,"credentialRef":"vault:K",
            "credentialRevision":1,"adapterVersion":"openai-compatible-chat@1","declarationRevision":3});
        assert_eq!(stale_reason(&obs("platform"), &now), None);
        assert!(stale_reason(&obs("workerPool"), &now).is_some());
        for (k, v) in [
            ("endpointId", json!("f")),
            ("endpointVersion", json!(3)),
            ("credentialRevision", json!(2)),
            ("credentialRef", json!("vault:L")),
            ("adapterVersion", json!("openai-compatible-chat@2")),
            ("declarationRevision", json!(4)),
        ] {
            let prior = now[k].clone();
            now[k] = v;
            assert!(stale_reason(&obs("platform"), &now).is_some(), "{k}");
            now[k] = prior;
        }
    }

    #[test]
    fn worker_url_rules() {
        let e = |base: &str| Endpoint {
            id: "e".into(),
            alias: "a".into(),
            version: 1,
            base_url: base.into(),
            credential_ref: None,
            credential_revision: None,
            prompt_rate: 0,
            completion_rate: 0,
            store: false,
            marker: None,
        };
        let r = "openai-compatible:a:m";
        assert_eq!(
            call_url(r, Some(&e("https://api.example.com/v1/"))).map(|u| u.to_string()),
            Some("https://api.example.com/v1/chat/completions".into())
        );
        assert!(call_url(r, Some(&e("http://example.com/v1"))).is_none());
        assert!(call_url(r, Some(&e("http://127.0.0.1:6000/v1"))).is_none());
        assert!(call_url(r, None).is_none());
        assert_eq!(
            origin(&call_url(r, Some(&e("http://127.0.0.1:8080/v1"))).unwrap()),
            "http://127.0.0.1:8080"
        );
    }
}
