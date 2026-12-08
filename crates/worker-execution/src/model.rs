use super::{Executor, JobError, resolve_env};
use aicos_models::{Provider, response};
use reqwest::{Client, Url};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

pub struct ModelFailure {
    pub message: String,
    pub transient: bool,
    pub delivery: &'static str,
    pub response_id: Option<String>,
    /// The provider's HTTP status when it answered with one (key-group rotation, ADR-0225).
    pub status: Option<u16>,
    /// The provider's `Retry-After` on a 429, as sent.
    pub retry_after: Option<String>,
}
impl ModelFailure {
    fn new(message: impl Into<String>, transient: bool, delivery: &'static str) -> Self {
        Self {
            message: message.into(),
            transient,
            delivery,
            response_id: None,
            status: None,
            retry_after: None,
        }
    }
}
pub struct ModelRoute {
    pub provider: Provider,
    pub model: String,
    pub url: Url,
    pub credential: Option<String>,
    pub priced: bool,
    pub store: bool,
}
impl ModelRoute {
    pub fn adapter(&self) -> Value {
        let (id, provider) = match self.provider {
            Provider::Ollama => ("ollama-chat@1", "ollama"),
            Provider::Compatible => ("openai-compatible-chat@1", "openai-compatible"),
        };
        json!({"id":id,"provider":provider,"model":self.model})
    }
    pub fn body(
        &self,
        messages: &Value,
        tools: &Value,
        allowance: Option<u64>,
    ) -> Result<String, ModelFailure> {
        aicos_models::serialize_request(self.provider,&json!({"model":self.model,"messages":messages,"tools":tools,"maxOutputTokens":allowance}).to_string(),self.store)
            .map_err(|_|ModelFailure::new("invalid model request",false,"not_sent"))
    }
    pub async fn chat(
        &self,
        http: &Client,
        body: String,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<Value, ModelFailure> {
        let started = Instant::now();
        let call = async {
            let mut url = self.url.clone();
            let mut method = reqwest::Method::POST;
            let mut res = None;
            for _ in 0..=20 {
                let mut req = http.request(method.clone(), url.clone());
                if method == reqwest::Method::POST {
                    req = req
                        .header("content-type", "application/json")
                        .body(body.clone());
                }
                if let Some(token) = &self.credential {
                    req = req.bearer_auth(token);
                }
                let response = req.send().await.map_err(|e| {
                    ModelFailure::new(
                        "model endpoint unreachable: TypeError",
                        true,
                        if e.is_connect() {
                            "not_sent"
                        } else {
                            "unknown"
                        },
                    )
                })?;
                if self.provider == Provider::Ollama
                    && matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308)
                    && let Some(next) = response.headers().get("location")
                {
                    url = url.join(next.to_str().unwrap_or("")).map_err(|_| {
                        ModelFailure::new("model endpoint unreachable: TypeError", true, "unknown")
                    })?;
                    if !aicos_outbound::fetch_url_allowed(&url) {
                        return Err(ModelFailure::new(
                            "model endpoint unreachable: TypeError",
                            true,
                            "unknown",
                        ));
                    }
                    if matches!(response.status().as_u16(), 301..=303) {
                        method = reqwest::Method::GET;
                    }
                    continue;
                }
                res = Some(response);
                break;
            }
            let res = res.ok_or_else(|| {
                ModelFailure::new("model endpoint unreachable: TypeError", true, "unknown")
            })?;
            let status = res.status();
            if !status.is_success() {
                let n = status.as_u16();
                let msg = if status.is_redirection() && self.provider == Provider::Compatible {
                    format!("model endpoint redirected ({n}); redirects are not followed")
                } else if self.store && status.is_client_error() && n != 429 {
                    format!(
                        "model endpoint returned {n}; this endpoint sends store: true (stored completion receipts), which a provider that does not support it refuses — turn the setting off if it does not"
                    )
                } else {
                    format!("model endpoint returned {n}")
                };
                let mut failure = ModelFailure::new(
                    msg,
                    status.is_server_error() || n == 429,
                    if n < 500 { "refused" } else { "unknown" },
                );
                failure.status = Some(n);
                failure.retry_after = res
                    .headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .map(|v| v.chars().take(64).collect());
                return Err(failure);
            }
            let body = res.text().await.map_err(|_| {
                ModelFailure::new(
                    "model endpoint returned a malformed response",
                    false,
                    "unknown",
                )
            })?;
            let raw = response::decode(self.provider, &body, self.priced).map_err(|e| match e {
                response::Failure::Model(message, id) => ModelFailure {
                    message: message.into(),
                    transient: false,
                    delivery: "unknown",
                    response_id: id,
                    status: None,
                    retry_after: None,
                },
                _ => ModelFailure::new(
                    if self.provider == Provider::Compatible {
                        "model endpoint returned a malformed response"
                    } else {
                        "model call failed"
                    },
                    false,
                    "unknown",
                ),
            })?;
            let mut value: Value = serde_json::from_str(&raw)
                .map_err(|_| ModelFailure::new("model call failed", false, "unknown"))?;
            let nanos = value
                .as_object_mut()
                .and_then(|o| o.remove("durationNanos"))
                .and_then(|n| n.as_f64())
                .unwrap_or_default();
            value["durationMs"] = json!(if self.provider == Provider::Ollama {
                (nanos / 1e6).round().max(0.) as u64
            } else {
                started.elapsed().as_millis() as u64
            });
            Ok(value)
        };
        tokio::select! {biased;_=cancel.cancelled()=>Err(ModelFailure::new("model call aborted",true,"unknown")),
        result=tokio::time::timeout(timeout,call)=>result.unwrap_or_else(|_|Err(ModelFailure::new("model endpoint unreachable: TimeoutError",true,"unknown")))}
    }
}

pub fn route(
    route: &str,
    endpoint: &Value,
    ollama: &Url,
    allow_loopback: bool,
    credential: Option<String>,
) -> Result<ModelRoute, String> {
    let (provider, model) = route.split_once(':').ok_or("invalid model route")?;
    if provider == "ollama" {
        return Ok(ModelRoute {
            provider: Provider::Ollama,
            model: model.into(),
            url: ollama.join("/api/chat").map_err(|e| e.to_string())?,
            credential: None,
            priced: false,
            store: false,
        });
    }
    if provider != "openai-compatible" {
        return Err(format!(
            "model provider \"{provider}\" is not available on this worker"
        ));
    }
    let (alias, model) = model
        .split_once(':')
        .ok_or("invalid OpenAI-compatible route")?;
    if endpoint["alias"] != alias {
        return Err(format!(
            "no model endpoint \"{alias}\" is configured for this company"
        ));
    }
    let base = endpoint["baseUrl"]
        .as_str()
        .ok_or("invalid model URL")?
        .trim_end_matches('/');
    let url = Url::parse(&format!("{base}/chat/completions")).map_err(|e| e.to_string())?;
    let plain_loopback = base.starts_with("http://")
        && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if !(base.starts_with("https://") || plain_loopback)
        || base.chars().any(char::is_whitespace)
        || url.query().is_some()
        || url.fragment().is_some()
        || !aicos_outbound::fetch_url_allowed(&url)
    {
        return Err("invalid model URL".into());
    }
    let host = url
        .host_str()
        .unwrap_or("")
        .trim_matches(&['[', ']'][..])
        .to_ascii_lowercase();
    if !allow_loopback
        && (host == "localhost"
            || host.ends_with(".localhost")
            || host
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback() || ip.is_unspecified()))
    {
        return Err("loopback model endpoints are disabled on this deployment".into());
    }
    Ok(ModelRoute {
        provider: Provider::Compatible,
        model: model.into(),
        url,
        credential,
        priced: ["promptPer1kMicros", "completionPer1kMicros"]
            .iter()
            .any(|k| endpoint["pricing"][k].as_u64().unwrap_or(0) > 0),
        store: endpoint["storeCompletions"] == true,
    })
}

pub async fn pool_call(
    executor: &Executor,
    input: &Value,
    cancel: &CancellationToken,
) -> Result<Value, JobError> {
    let route_name = input["route"].as_str().unwrap_or_default();
    if route_name == "test:scripted"
        && let Some(text) = &executor.scripted
    {
        return Ok(
            json!({"ok":true,"adapter":{"id":"scripted-test@1","provider":"test","model":"scripted"},"response":{"content":text,"toolCalls":[],"promptTokens":12,"completionTokens":6,"durationMs":1},"latencyMs":0}),
        );
    }
    let started = Instant::now();
    let route = (|| {
        let credential = input
            .pointer("/endpoint/credentialRef")
            .and_then(Value::as_str)
            .map(|r| resolve_env(r, &executor.tenant))
            .transpose()
            .map_err(|e| e.message)?;
        route(
            route_name,
            &input["endpoint"],
            &executor.ollama_url,
            executor.allow_loopback,
            credential,
        )
    })();
    let route = match route {
        Ok(r) => r,
        Err(msg) => {
            return Ok(
                json!({"ok":false,"transient":false,"error":format!("model route {route_name} is unavailable on this private worker: {msg}").chars().take(1000).collect::<String>(),"latencyMs":0}),
            );
        }
    };
    let limit = match (input["maxOutputTokens"].as_u64(), executor.output_cap) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    };
    let tools = input.get("tools").cloned().unwrap_or_else(|| json!([]));
    let body = route
        .body(&input["messages"], &tools, limit)
        .map_err(|e| JobError::invalid(e.message))?;
    let response = route
        .chat(
            &executor.http,
            body,
            Duration::from_millis(input["timeoutMs"].as_u64().unwrap_or(150000)),
            cancel,
        )
        .await;
    let elapsed = started.elapsed().as_millis() as u64;
    Ok(match response {
        Ok(mut response) => {
            if let Some(o) = response.as_object_mut() {
                o.remove("providerResponseId");
            }
            json!({"ok":true,"adapter":route.adapter(),"response":response,"latencyMs":elapsed})
        }
        Err(e) => {
            json!({"ok":false,"transient":e.transient,"error":e.message.chars().take(1000).collect::<String>(),"latencyMs":elapsed})
        }
    })
}
