use super::*;
use aicos_models::{
    receipt,
    spend::{BigInt, reservation},
};
use chrono::{DateTime, SecondsFormat};
use std::time::Duration;
use zeroize::Zeroizing;

pub(super) struct Reason {
    pub code: &'static str,
    pub message: String,
}
impl Reason {
    fn new(code: &'static str, detail: Option<&str>) -> Self {
        let message = match code {
            "not_ambiguous" => {
                "Only a hold whose call may have been billed (ambiguous) can be reconciled."
            }
            "unsupported_route" => {
                "This route has no provider whose usage records can be read back; the hold stays in full."
            }
            "no_provider_response" => NO_RESPONSE,
            "endpoint_changed" => ENDPOINT_CHANGED,
            "endpoint_unavailable" => {
                "The endpoint's credential cannot be used, or the endpoint may not be reached from here. The hold stays in full."
            }
            "provider_unavailable" => {
                "The provider could not be asked for its usage record. The hold stays in full; try again later."
            }
            "provider_record_not_found" => {
                "The provider has no usage record for this response (it did not retain the answer). The hold stays in full."
            }
            "provider_record_unusable" => {
                "The provider's record is not usable evidence. The hold stays in full."
            }
            "model_mismatch" => {
                "The provider's record is for a different model than this call's route. The hold stays in full."
            }
            _ => unreachable!(),
        };
        Self {
            code,
            message: detail.map_or_else(|| message.into(), |s| format!("{message} ({s})")),
        }
    }
}
pub(super) const ENDPOINT_CHANGED: &str = "The model endpoint was changed or removed after this call was authorized, so a record read from it now cannot be attributed to the call. The hold stays in full.";
pub(super) const NO_RESPONSE: &str = "No answer arrived for this call (for example, it timed out before the provider responded), so there is no provider response id to match a usage record to. The hold stays in full.";
pub(super) struct Lookup {
    url: url::Url,
    model: String,
    id: String,
    store: bool,
    key: Option<Zeroizing<String>>,
}
pub(super) async fn prepare(
    app: &App,
    ctx: &mut TenantScope,
    row: &PgRow,
    view: &Value,
) -> Result<Result<Lookup, Reason>, Problem> {
    let state = view["state"].as_str().ok_or(Problem::Internal)?;
    if state != "ambiguous" {
        return Ok(Err(Reason::new(
            "not_ambiguous",
            Some(&format!("this hold is {state}")),
        )));
    }
    let route = view["route"].as_str().ok_or(Problem::Internal)?;
    if endpoint_alias(route).is_none() {
        return Ok(Err(Reason::new("unsupported_route", None)));
    }
    let Some(id) = view["providerResponseId"]
        .as_str()
        .filter(|s| !s.is_empty())
    else {
        return Ok(Err(Reason::new("no_provider_response", None)));
    };
    if view["endpoint"].is_null() {
        return Ok(Err(Reason::new("endpoint_changed", None)));
    }
    let base: &str = row.try_get("base_url")?;
    let mut url = url::Url::parse(base).map_err(|_| Problem::Internal)?;
    if !app.loopback_models && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")) {
        return Ok(Err(Reason::new("endpoint_unavailable", None)));
    }
    let Ok(key) = secrets::credential(
        app,
        ctx,
        row.try_get("company_id")?,
        row.try_get("credential_ref")?,
        "this service",
    )
    .await
    else {
        return Ok(Err(Reason::new("endpoint_unavailable", None)));
    };
    if !receipt::valid_id(id) {
        return Ok(Err(Reason::new(
            "provider_record_unusable",
            Some("the response id is not one the ledger records"),
        )));
    }
    let suffix = if url.path().ends_with('/') { "" } else { "/" };
    url.set_path(&format!(
        "{}{suffix}chat/completions/{}",
        url.path(),
        id.replace(':', "%3A")
    ));
    let model = route
        .splitn(3, ':')
        .nth(2)
        .ok_or(Problem::Internal)?
        .to_owned();
    Ok(Ok(Lookup {
        url,
        model,
        id: id.into(),
        key,
        store: row.try_get("store_completions")?,
    }))
}

pub(super) enum Evidence {
    Found(Receipt),
    Unmatched(Reason),
}
fn unusable(detail: &str) -> Evidence {
    Evidence::Unmatched(Reason::new("provider_record_unusable", Some(detail)))
}

impl Lookup {
    pub(super) async fn lookup(self, app: &App) -> Evidence {
        let unavailable =
            |detail: &str| Evidence::Unmatched(Reason::new("provider_unavailable", Some(detail)));
        let Some(client) = app.provider_http.as_ref() else {
            return unavailable("model endpoint unreachable: TypeError");
        };
        let mut request = client
            .get(self.url.clone())
            .header("user-agent", "node")
            .timeout(Duration::from_secs(10));
        if let Some(key) = &self.key {
            request = request.bearer_auth(key.as_str());
        }
        let response = match request.send().await {
            Ok(r) => r,
            Err(e) => {
                return unavailable(if e.is_timeout() {
                    "model endpoint unreachable: TimeoutError"
                } else {
                    "model endpoint unreachable: TypeError"
                });
            }
        };
        let status = response.status();
        if status == StatusCode::NOT_FOUND {
            return Evidence::Unmatched(Reason::new(
                "provider_record_not_found",
                Some(if self.store {
                    "the call asked the provider to store it (store: true), but the provider retained nothing"
                } else {
                    "this endpoint does not ask the provider to store completions; an owner or admin can turn on stored completion receipts for later calls"
                }),
            ));
        }
        if status.is_redirection() {
            return unavailable(&format!(
                "model endpoint redirected ({}); redirects are not followed",
                status.as_u16()
            ));
        }
        if !status.is_success() {
            return unavailable(&format!("model endpoint returned {}", status.as_u16()));
        }
        let Ok(bytes) = response.bytes().await else {
            return unusable("the provider returned a malformed record");
        };
        let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
        let Ok(body) = serde_json::from_str::<Value>(&String::from_utf8_lossy(bytes)) else {
            return unusable("the provider returned a malformed record");
        };
        let utf16 = |field: &str| {
            body[field]
                .as_str()
                .map(|v| v.encode_utf16().collect::<Vec<_>>())
        };
        let object = utf16("object");
        let id = utf16("id");
        let model = utf16("model");
        let parsed = receipt::validate(
            body.is_object().then(|| receipt::Receipt {
                object: object.as_deref(),
                id: id.as_deref(),
                model: model.as_deref(),
                created: body["created"].as_f64(),
                prompt: body["usage"]["prompt_tokens"].as_f64(),
                completion: body["usage"]["completion_tokens"].as_f64(),
            }),
            &self.id.encode_utf16().collect::<Vec<_>>(),
        );
        let usage = match parsed {
            Ok(usage) => usage,
            Err(reason) => return unusable(reason),
        };
        let model = String::from_utf16_lossy(usage.model);
        if !receipt::same_model(&self.model.encode_utf16().collect::<Vec<_>>(), usage.model) {
            return Evidence::Unmatched(Reason::new(
                "model_mismatch",
                Some(&format!("{model}, not {}", self.model)),
            ));
        }
        Evidence::Found(Receipt {
            id: self.id,
            model,
            prompt: usage.prompt,
            completion: usage.completion,
            created: usage.created,
        })
    }
}
pub(super) struct Receipt {
    pub id: String,
    pub model: String,
    pub prompt: f64,
    pub completion: f64,
    created: Option<f64>,
}
impl Receipt {
    pub(super) fn preview(&self, row: &PgRow, view: &mut Value) -> Result<(), Problem> {
        let tariff = &view["tariff"];
        let integer = |n: f64| {
            format!("{n:.0}")
                .parse::<BigInt>()
                .map_err(|_| Problem::Internal)
        };
        let amount = reservation(
            integer(self.prompt)?,
            integer(self.completion)?,
            tariff["promptPer1kMicros"]
                .as_i64()
                .ok_or(Problem::Internal)?
                .into(),
            tariff["completionPer1kMicros"]
                .as_i64()
                .ok_or(Problem::Internal)?
                .into(),
        );
        let reserved = view["reservedMicros"].as_i64().ok_or(Problem::Internal)?;
        let to_number = |n: BigInt| n.to_string().parse::<f64>().map_err(|_| Problem::Internal);
        let settled = to_number(amount.clone())?;
        let exceeded = tariff["promptTokenBound"]
            .as_f64()
            .zip(tariff["outputTokenBound"].as_f64())
            .is_some_and(|(p, c)| {
                self.prompt > p || self.completion > c || amount > reserved.into()
            });
        let created = self
            .created
            .map(|seconds| {
                DateTime::from_timestamp(seconds as i64, 0)
                    .map(|v| v.to_rfc3339_opts(SecondsFormat::Millis, true))
                    .ok_or(Problem::Internal)
            })
            .transpose()?;
        view["matched"] = json!(true);
        view["usage"] = json!({"providerResponseId":self.id,"providerModel":self.model,"createdAt":created,"promptTokens":self.prompt,"completionTokens":self.completion});
        view["settlement"] = json!({"settledMicros":settled,"availableChangeMicros":to_number(BigInt::from(reserved)-amount)?,"exceededBound":exceeded});
        if let Some(limit) = row.try_get::<Option<i64>, _>("limit_micros")? {
            let used = row.try_get::<i64, _>("settled")? as f64;
            let held = row.try_get::<i64, _>("held")? as f64;
            view["available"] = json!({"limitMicros":limit,"beforeMicros":(limit as f64-used-held).max(0.0),
                "afterMicros":(limit as f64-(used+settled)-(held-reserved as f64)).max(0.0)});
        }
        Ok(())
    }
}
