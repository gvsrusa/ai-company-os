//! Cowork 07a: verify one AI employee's configured model route (ADR-0034) with one bounded,
//! non-generating metadata read, and read back the content-free receipts.
//!
//! The check runs where the employee's model calls run. Platform employees are checked from this
//! service, against the same configured destination the platform worker calls (the endpoint's base
//! URL, or `OLLAMA_URL`). A private worker pool has no probe, so its routes are `unavailable`.
//! Policy denials are decided before anything is sent: they send zero requests. The credential is
//! resolved here and never leaves this module except as an `authorization` header to the endpoint.
use super::*;
use crate::resources::readiness::routes::endpoint_alias;
use chrono::{SecondsFormat, Utc};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

const TIMEOUT: Duration = Duration::from_secs(10);
const BODY_LIMIT: usize = 1 << 20;
const ACTION: &str = "model_route.verified";

struct Input {
    agent: String,
    agent_version: i32,
    route: String,
    policy_version: i32,
    endpoint_version: Option<i32>,
}

fn route_ok(s: &str) -> bool {
    let Some((provider, model)) = s.split_once(':') else {
        return false;
    };
    !provider.is_empty()
        && provider
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && (1..=100).contains(&model.len())
        && model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:/-".contains(&b))
}

fn input_data(req: &Request) -> Result<Input, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let agent = match obj.get("agentId").and_then(Value::as_str) {
        Some(s) if crate::http::parsed_uuid(s).is_some() => s.to_ascii_lowercase(),
        _ => {
            errors.push(issue("agentId", "Invalid UUID"));
            String::new()
        }
    };
    let integer = |key: &str, min: i32, errors: &mut Vec<Value>| match obj.get(key) {
        Some(v)
            if v.as_i64()
                .is_some_and(|n| n >= i64::from(min) && n <= i64::from(i32::MAX)) =>
        {
            v.as_i64().map(|n| n as i32)
        }
        other => {
            errors.push(issue(
                key,
                &format!(
                    "Invalid input: expected an integer >= {min}, received {}",
                    type_name(other)
                ),
            ));
            None
        }
    };
    let agent_version = integer("agentVersion", 1, &mut errors).unwrap_or(0);
    let policy_version = integer("policyVersion", 0, &mut errors).unwrap_or(0);
    let endpoint_version = match obj.get("endpointVersion") {
        None | Some(Value::Null) => None,
        Some(_) => integer("endpointVersion", 1, &mut errors),
    };
    let route = match obj.get("route").and_then(Value::as_str) {
        Some(s) if route_ok(s) => s.to_owned(),
        _ => {
            errors.push(issue(
                "route",
                "must look like provider:model, e.g. ollama:qwen3:4b",
            ));
            String::new()
        }
    };
    input::check_keys(
        obj,
        &[
            "agentId",
            "agentVersion",
            "route",
            "policyVersion",
            "endpointVersion",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Input {
        agent,
        agent_version,
        route,
        policy_version,
        endpoint_version,
    })
}

/// What to do for a route, decided before anything is sent.
enum Plan {
    Done(Value),
    Probe {
        url: url::Url,
        ollama: bool,
        model: String,
        key: Option<Zeroizing<String>>,
    },
}
fn outcome(status: &str, reason: impl Into<String>) -> Value {
    let reason: String = reason.into();
    let reason: String = reason.chars().take(500).collect();
    if status == "unsupported" {
        json!({"status":status,"reason":reason,"httpStatus":null})
    } else {
        json!({"status":status,"reason":reason})
    }
}
fn denied(code: &str, reason: impl Into<String>) -> Plan {
    let mut v = outcome("policyDenied", reason);
    v["code"] = json!(code);
    Plan::Done(v)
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
/// The model list URL under an endpoint base URL, by the same rules the platform worker applies
/// to `{base}/chat/completions`; None when the worker would refuse the destination.
pub(super) fn models_url(base: &str) -> Option<url::Url> {
    let base = base.trim_end_matches('/');
    let url = url::Url::parse(&format!("{base}/models")).ok()?;
    let plain_loopback = base.starts_with("http://") && loopback(&url);
    ((base.starts_with("https://") || plain_loopback)
        && !base.chars().any(char::is_whitespace)
        && url.query().is_none()
        && url.fragment().is_none()
        && aicos_outbound::fetch_url_allowed(&url))
    .then_some(url)
}

/// Whether a model list body names `model`. OpenAI-compatible: `data[].id`; Ollama: `models[]`
/// `name` or `model`, where an untagged name means `:latest`.
pub(super) fn listed(body: &Value, ollama: bool, model: &str) -> Option<(bool, usize)> {
    let (field, keys): (&str, &[&str]) = if ollama {
        ("models", &["name", "model"])
    } else {
        ("data", &["id"])
    };
    let items = body.get(field)?.as_array()?;
    let latest = (!model.contains(':')).then(|| format!("{model}:latest"));
    let found = items.iter().any(|m| {
        keys.iter().filter_map(|k| m[*k].as_str()).any(|name| {
            name == model
                || latest.as_deref() == Some(name)
                || (ollama && name.strip_suffix(":latest") == Some(model))
        })
    });
    Some((found, items.len()))
}

async fn probe(
    app: &App,
    plan_url: url::Url,
    ollama: bool,
    model: &str,
    key: Option<&str>,
) -> Value {
    let operation = if ollama { "ollamaTags" } else { "listModels" };
    let Some(client) = app.provider_http.as_ref() else {
        return outcome(
            "unavailable",
            "This deployment has no outbound model client configured, so nothing was sent.",
        );
    };
    let started = Instant::now();
    let mut request = client
        .get(plan_url)
        .header("user-agent", "node")
        .header("accept", "application/json");
    if let Some(key) = key {
        request = request.bearer_auth(key);
    }
    let read = async {
        let mut response = request.send().await?;
        let status = response.status();
        let mut bytes = Vec::new();
        if status.is_success() {
            while let Some(chunk) = response.chunk().await? {
                if bytes.len() + chunk.len() > BODY_LIMIT {
                    return Ok((status, None));
                }
                bytes.extend_from_slice(&chunk);
            }
        }
        Ok::<_, reqwest::Error>((status, Some(bytes)))
    };
    let (status, bytes) = match tokio::time::timeout(TIMEOUT, read).await {
        Err(_) => {
            return outcome(
                "unreachable",
                "The endpoint did not answer within 10 seconds.",
            );
        }
        Ok(Err(e)) if e.is_timeout() => {
            return outcome(
                "unreachable",
                "The endpoint did not answer within 10 seconds.",
            );
        }
        Ok(Err(e)) if e.is_connect() => {
            return outcome(
                "unreachable",
                "No connection could be made to the endpoint.",
            );
        }
        Ok(Err(_)) => {
            return outcome(
                "unreachable",
                "The request to the endpoint failed before a complete answer arrived.",
            );
        }
        Ok(Ok(v)) => v,
    };
    let code = status.as_u16();
    if status.is_redirection() {
        return outcome(
            "unreachable",
            format!("The endpoint redirected ({code}); redirects are not followed."),
        );
    }
    if code == 401 || code == 403 {
        return outcome(
            "authRequired",
            format!(
                "The endpoint refused the request ({code}): the credential is missing, wrong or not entitled."
            ),
        );
    }
    if matches!(code, 404 | 405 | 501) {
        let mut v = outcome(
            "unsupported",
            format!("The endpoint has no model list to read ({code})."),
        );
        v["httpStatus"] = json!(code);
        return v;
    }
    if !status.is_success() {
        return outcome(
            "unreachable",
            format!("The endpoint answered with status {code}."),
        );
    }
    let unsupported = |reason: String| {
        let mut v = outcome("unsupported", reason);
        v["httpStatus"] = json!(code);
        v
    };
    let Some(bytes) = bytes else {
        return unsupported("The model list is larger than 1 MiB, so it was not read.".into());
    };
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
    let Some((found, count)) = serde_json::from_slice::<Value>(bytes)
        .ok()
        .and_then(|body| listed(&body, ollama, model))
    else {
        return unsupported(
            "The endpoint's answer is not a model list in the expected format.".into(),
        );
    };
    if !found {
        return unsupported(format!(
            "The endpoint answered with {count} model(s), and {model} is not among them."
        ));
    }
    json!({
        "status":"observed","operation":operation,"httpStatus":code,"modelListed":true,
        "modelsReported":count,"latencyMs":started.elapsed().as_millis().min(i64::MAX as u128) as i64
    })
}

async fn recorded_use(tx: &mut Tx, company: &str, route: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar("SELECT json_build_object('calls',count(*),'succeeded',count(*) FILTER (WHERE ok),
            'costMicros',coalesce(sum(cost_micros),0)::bigint,
            'lastCallAt',to_char(max(created_at) AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))::text
        FROM model_call_stats WHERE company_id=$1::text::uuid AND route=$2")
        .bind(company)
        .bind(route)
        .fetch_one(&mut **tx)
        .await?;
    parse(raw)
}

fn price(route: &str, endpoint: Option<&PgRow>) -> Result<Value, Problem> {
    if route.starts_with("ollama:") {
        return Ok(json!({"kind":"zero","local":true}));
    }
    let Some(row) = endpoint else {
        return Ok(json!({"kind":"unknown"}));
    };
    let prompt: i32 = row.try_get("price_per_1k_prompt_micros")?;
    let completion: i32 = row.try_get("price_per_1k_completion_micros")?;
    Ok(if prompt == 0 && completion == 0 {
        json!({"kind":"zero","local":false})
    } else {
        json!({"kind":"configured","promptPer1kMicros":prompt,"completionPer1kMicros":completion})
    })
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

const ENDPOINT_ROW: &str = "SELECT id::text,version,base_url,credential_ref,price_per_1k_prompt_micros,price_per_1k_completion_micros
    FROM model_endpoints WHERE company_id=$1::text::uuid AND alias=$2";

pub(in crate::resources) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    verify(&app, &id, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn verify(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let company = uuid_param("companyId", key)?;
    let input = input_data(&req)?;
    ensure_company(&mut ctx.tx, &company).await?;
    let agent = sqlx::query("SELECT version,model_routes,worker_pool_id::text AS pool FROM agents WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
        .bind(&input.agent)
        .bind(&company)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::MissingDetail("The AI employee was not found in this company."))?;
    let agent_version: i32 = agent.try_get("version")?;
    if agent_version != input.agent_version {
        return Err(Problem::PreconditionFailed(
            "The AI employee changed since you reviewed it. Reload and verify again.",
            Some(agent_version),
        ));
    }
    let routes: Vec<String> = agent.try_get("model_routes")?;
    if !routes.contains(&input.route) {
        return Err(Problem::InvalidInput(
            "The route is not one of this AI employee's routes.",
            json!([issue("route", "not one of this AI employee's routes")]),
        ));
    }
    let pool: Option<String> = agent.try_get("pool")?;
    let policy = super::super::policy(&mut ctx.tx, &company).await?;
    let policy_version = policy["version"].as_i64().unwrap_or(0) as i32;
    if policy_version != input.policy_version {
        return Err(Problem::PreconditionFailed(
            "The execution policy changed since you reviewed it. Reload and verify again.",
            Some(policy_version),
        ));
    }
    let route = input.route.as_str();
    let alias = endpoint_alias(route);
    let endpoint = match alias {
        Some(alias) => {
            sqlx::query(ENDPOINT_ROW)
                .bind(&company)
                .bind(alias)
                .fetch_optional(&mut *ctx.tx)
                .await?
        }
        None => None,
    };
    if let Some(row) = &endpoint {
        let version: i32 = row.try_get("version")?;
        if input.endpoint_version != Some(version) {
            return Err(Problem::PreconditionFailed(
                "The model endpoint changed since you reviewed it. Reload and verify again.",
                Some(version),
            ));
        }
    }
    let credential_ref: Option<String> = match &endpoint {
        Some(row) => row.try_get("credential_ref")?,
        None => None,
    };
    let revision = credential_revision(&mut ctx.tx, &company, credential_ref.as_deref()).await?;
    let price = price(route, endpoint.as_ref())?;
    let paid = price["kind"] == "configured";
    let allowed = policy["allowedModelRoutes"]
        .as_array()
        .is_some_and(|a| a.iter().any(|r| r == route));
    let (provider, model) = route.split_once(':').ok_or(Problem::Internal)?;

    // Decide before sending anything. Every refusal here sends zero requests.
    let plan = if !allowed {
        denied(
            "route_not_allowed",
            format!(
                "Execution policy version {policy_version} does not allow {route}, so no employee may use it, whether or not it is reachable."
            ),
        )
    } else if provider == "openai-compatible" && endpoint.is_none() {
        Plan::Done(outcome(
            "unavailable",
            format!(
                "No model endpoint named {} is configured for this company.",
                alias.unwrap_or("")
            ),
        ))
    } else if provider != "openai-compatible" && provider != "ollama" {
        Plan::Done(outcome(
            "unsupported",
            format!("There is no metadata check for the {provider} provider."),
        ))
    } else {
        let url = match &endpoint {
            Some(row) => models_url(row.try_get("base_url")?),
            None => std::env::var("OLLAMA_URL")
                .ok()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "http://127.0.0.1:11434".into())
                .parse::<url::Url>()
                .ok()
                .and_then(|u| u.join("/api/tags").ok())
                .filter(aicos_outbound::fetch_url_allowed),
        };
        match url {
            None => denied(
                "destination_not_allowed",
                "The destination is not one model calls may be sent to (scheme, port or address), so nothing was sent.",
            ),
            Some(url) if endpoint.is_some() && !app.loopback_models && loopback(&url) => denied(
                "loopback_disabled",
                "Loopback model endpoints are disabled on this deployment, so nothing was sent.",
            ),
            Some(_) if pool.is_some() && paid => denied(
                "pool_paid_route",
                "This employee runs on a private worker pool, where a paid call cannot be bounded in advance, so the route is refused there and nothing was sent.",
            ),
            Some(_) if pool.is_some() => Plan::Done(outcome(
                "unavailable",
                "This employee's model calls run on a private worker pool, which has no route check yet; nothing was sent from here.",
            )),
            Some(url) => {
                let key = match secrets::credential(
                    app,
                    &mut ctx,
                    &company,
                    credential_ref.as_deref(),
                    "the route check",
                )
                .await
                {
                    Ok(key) => Ok(key),
                    Err(Problem::LifecycleConflict(reason) | Problem::NotReadyDetail(reason)) => {
                        Err(reason)
                    }
                    Err(e) => return Err(e),
                };
                match key {
                    Ok(key) => Plan::Probe {
                        url,
                        ollama: endpoint.is_none(),
                        model: model_name(route, provider, model),
                        key,
                    },
                    Err(reason) => Plan::Done(outcome("authRequired", reason)),
                }
            }
        }
    };
    let recorded = recorded_use(&mut ctx.tx, &company, route).await?;
    // The probe runs outside the transaction: a slow endpoint must not hold a connection.
    ctx.tx.commit().await?;
    let (outcome, sent) = match plan {
        Plan::Done(v) => (v, 0),
        Plan::Probe {
            url,
            ollama,
            model,
            key,
        } => (
            probe(app, url, ollama, &model, key.as_deref().map(String::as_str)).await,
            1,
        ),
    };
    let checked_at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let location = match &pool {
        Some(p) => json!({"kind":"workerPool","workerPoolId":p}),
        None => json!({"kind":"platform"}),
    };
    let endpoint_id: Option<String> = match &endpoint {
        Some(row) => Some(row.try_get("id")?),
        None => None,
    };
    let receipt = json!({
        "companyId":company,"agentId":input.agent,"route":route,"location":location,
        "checked":{"agentVersion":agent_version,"policyVersion":policy_version,"endpointId":endpoint_id,
            "endpointVersion":input.endpoint_version.filter(|_| endpoint.is_some()),
            "credentialRef":credential_ref,"credentialRevision":revision},
        "checkedAt":checked_at,"requestsSent":sent,"outcome":outcome,"price":price,
    });
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &input.agent,
        kind: "agent",
        version: agent_version,
    }
    .record(
        &mut ctx.tx,
        ACTION,
        "ModelRouteVerified",
        receipt.clone(),
        json!({"agentId":input.agent,"companyId":company,"route":route,"status":receipt["outcome"]["status"]}),
    )
    .await?;
    let evidence: Option<String> = sqlx::query_scalar(
        "SELECT id::text FROM audit_events WHERE correlation_id=$1::text::uuid AND action=$2 AND resource_id=$3::text::uuid ORDER BY created_at DESC LIMIT 1",
    )
    .bind(&id.0)
    .bind(ACTION)
    .bind(&input.agent)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    ctx.tx.commit().await?;
    let mut body = receipt;
    body["evidenceRef"] = json!(evidence);
    body["recordedUse"] = recorded;
    body["current"] = json!(true);
    body["staleReason"] = Value::Null;
    Ok(Entity(body).into_response())
}

fn model_name(route: &str, provider: &str, model: &str) -> String {
    if provider == "ollama" {
        return model.to_owned();
    }
    route.splitn(3, ':').nth(2).unwrap_or("").to_owned()
}

pub(in crate::resources) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    headers: HeaderMap,
) -> Response {
    receipts(&app, &headers, &company)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

/// Why a receipt no longer describes the route as configured now; None when it still does.
pub(super) fn stale_reason(receipt: &Value, now: &Value) -> Option<&'static str> {
    let checked = &receipt["checked"];
    if now["agent"].is_null() {
        return Some("The AI employee no longer exists.");
    }
    if !now["agent"]["routes"]
        .as_array()
        .is_some_and(|r| r.iter().any(|r| *r == receipt["route"]))
    {
        return Some("The route is no longer one of this AI employee's routes.");
    }
    if now["agent"]["location"] != receipt["location"] {
        return Some("The AI employee now runs somewhere else.");
    }
    if now["endpointId"] != checked["endpointId"]
        || now["endpointVersion"] != checked["endpointVersion"]
    {
        return Some("The model endpoint changed after this check.");
    }
    if now["credentialRef"] != checked["credentialRef"]
        || now["credentialRevision"] != checked["credentialRevision"]
    {
        return Some("The credential changed after this check.");
    }
    None
}

async fn receipts(app: &App, headers: &HeaderMap, key: &str) -> Result<Response, Problem> {
    // Receipts live in the audit trail, which owners, admins and auditors read.
    let mut ctx = scope(app, headers, None, "audit.read").await?;
    let company = uuid_param("companyId", key)?;
    ensure_company(&mut ctx.tx, &company).await?;
    let rows = sqlx::query(
        "SELECT DISTINCT ON (resource_id,event_metadata->>'route') id::text AS id,event_metadata::text AS body
         FROM audit_events WHERE action=$2 AND resource_type='agent' AND event_metadata->>'companyId'=$1
         ORDER BY resource_id,event_metadata->>'route',created_at DESC,id LIMIT 500",
    )
    .bind(&company)
    .bind(ACTION)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let agents: HashMap<String, Value> = sqlx::query(
        "SELECT id::text AS id,model_routes,worker_pool_id::text AS pool FROM agents WHERE company_id=$1::text::uuid",
    )
    .bind(&company)
    .fetch_all(&mut *ctx.tx)
    .await?
    .into_iter()
    .map(|r| {
        let pool: Option<String> = r.try_get("pool")?;
        let routes: Vec<String> = r.try_get("model_routes")?;
        Ok((
            r.try_get::<String, _>("id")?,
            json!({"routes":routes,"location":match pool {
                Some(p) => json!({"kind":"workerPool","workerPoolId":p}),
                None => json!({"kind":"platform"}),
            }}),
        ))
    })
    .collect::<Result<_, Problem>>()?;
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        let mut body = parse(row.try_get("body")?)?;
        let route = body["route"].as_str().unwrap_or("").to_owned();
        let mut now = json!({"agent":agents.get(body["agentId"].as_str().unwrap_or("")),
            "endpointId":null,"endpointVersion":null,"credentialRef":null,"credentialRevision":null});
        if let Some(alias) = endpoint_alias(&route)
            && let Some(e) = sqlx::query(ENDPOINT_ROW)
                .bind(&company)
                .bind(alias)
                .fetch_optional(&mut *ctx.tx)
                .await?
        {
            let reference: Option<String> = e.try_get("credential_ref")?;
            now["endpointId"] = json!(e.try_get::<String, _>("id")?);
            now["endpointVersion"] = json!(e.try_get::<i32, _>("version")?);
            now["credentialRevision"] =
                json!(credential_revision(&mut ctx.tx, &company, reference.as_deref()).await?);
            now["credentialRef"] = json!(reference);
        }
        let stale = stale_reason(&body, &now);
        body["evidenceRef"] = json!(row.try_get::<String, _>("id")?);
        body["recordedUse"] = recorded_use(&mut ctx.tx, &company, &route).await?;
        body["current"] = json!(stale.is_none());
        body["staleReason"] = json!(stale);
        items.push(body);
    }
    ctx.tx.commit().await?;
    Ok(Entity(json!({ "items": items })).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_list_matching() {
        let openai = json!({"object":"list","data":[{"id":"gpt-test"},{"id":"other"}]});
        assert_eq!(listed(&openai, false, "gpt-test"), Some((true, 2)));
        assert_eq!(listed(&openai, false, "missing"), Some((false, 2)));
        assert_eq!(listed(&json!({"data":"x"}), false, "m"), None);
        let tags =
            json!({"models":[{"name":"qwen3:4b","model":"qwen3:4b"},{"name":"llama3:latest"}]});
        assert_eq!(listed(&tags, true, "qwen3:4b"), Some((true, 2)));
        assert_eq!(listed(&tags, true, "llama3"), Some((true, 2)));
        assert_eq!(listed(&tags, true, "qwen3:8b"), Some((false, 2)));
        assert_eq!(listed(&openai, true, "gpt-test"), None);
    }

    #[test]
    fn model_list_url_follows_worker_rules() {
        assert_eq!(
            models_url("https://api.example.com/v1/").map(|u| u.to_string()),
            Some("https://api.example.com/v1/models".into())
        );
        assert!(models_url("http://127.0.0.1:11434/v1").is_some());
        assert!(models_url("http://example.com/v1").is_none());
        // A port on the Fetch bad-port list is never contacted.
        assert!(models_url("http://127.0.0.1:6000/v1").is_none());
        assert!(models_url("https://user:pw@example.com/v1").is_none());
    }

    #[test]
    fn route_shape() {
        assert!(route_ok("ollama:qwen3:4b"));
        assert!(route_ok("openai-compatible:acme:gpt-4o"));
        assert!(!route_ok("ollama"));
        assert!(!route_ok("Ollama:x"));
        assert!(!route_ok("ollama:has space"));
    }

    #[test]
    fn staleness() {
        let receipt = json!({"route":"openai-compatible:a:m","location":{"kind":"platform"},
            "checked":{"endpointId":"e","endpointVersion":2,"credentialRef":"vault:K","credentialRevision":1}});
        let mut now = json!({"agent":{"routes":["openai-compatible:a:m"],"location":{"kind":"platform"}},
            "endpointId":"e","endpointVersion":2,"credentialRef":"vault:K","credentialRevision":1});
        assert_eq!(stale_reason(&receipt, &now), None);
        now["credentialRevision"] = json!(2);
        assert_eq!(
            stale_reason(&receipt, &now),
            Some("The credential changed after this check.")
        );
        now["credentialRevision"] = json!(1);
        now["endpointVersion"] = json!(3);
        assert!(stale_reason(&receipt, &now).is_some());
        now["endpointVersion"] = json!(2);
        now["agent"]["location"] = json!({"kind":"workerPool","workerPoolId":"p"});
        assert!(stale_reason(&receipt, &now).is_some());
        now["agent"] = json!({"routes":[],"location":{"kind":"platform"}});
        assert!(stale_reason(&receipt, &now).is_some());
        now["agent"] = Value::Null;
        assert!(stale_reason(&receipt, &now).is_some());
    }
}
