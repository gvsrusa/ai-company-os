pub mod catalog;
pub mod integrations;
pub mod mcp;
pub mod metrics;
pub mod model_http;
pub mod outbound;
pub mod png;
pub mod push;
pub mod readonly;
pub mod receipt;
pub mod render;
pub mod routing;
pub mod runner;
pub mod spend;
pub mod stop_reports;
pub mod work_queue;
pub mod workspace;

use napi_derive::napi;

#[napi]
pub fn acceptance_summary(json: String, max_bytes: u32) -> napi::Result<String> {
    let input = serde_json::from_str(&json)
        .map_err(|e| napi::Error::from_reason(format!("Invalid acceptance summary: {e}")))?;
    Ok(aicos_api_core::summary::body(&input, max_bytes as usize))
}

#[napi]
pub fn search_excerpt(text: String, query: String, max: u32) -> String {
    aicos_api_core::search::excerpt(&text, &query, max as usize)
}

#[napi]
pub fn can(role: String, action: String) -> bool {
    aicos_authz::can(&role, &action)
}

use napi::{Error, Result, bindgen_prelude::Buffer};

#[napi(object)]
pub struct SecretBinding {
    pub tenant_id: String,
    pub company_id: String,
    pub name: String,
    pub version: i32,
}

impl SecretBinding {
    fn row(&self) -> aicos_vault::Binding<'_> {
        aicos_vault::Binding {
            tenant: &self.tenant_id,
            company: &self.company_id,
            name: &self.name,
            version: self.version,
        }
    }
}

#[napi(object)]
pub struct SealedValue {
    pub value_ct: Buffer,
    pub data_key_ct: Buffer,
}

#[napi]
pub fn seal_vault(
    row: SecretBinding,
    version: i32,
    master: Buffer,
    value: Buffer,
) -> Result<SealedValue> {
    let envelope = aicos_vault::seal(&row.row(), version, &master, &value)
        .map_err(|e| Error::from_reason(e.to_string()))?;
    Ok(SealedValue {
        value_ct: envelope.value.into(),
        data_key_ct: envelope.data_key.into(),
    })
}

#[napi]
pub fn open_vault(
    row: SecretBinding,
    version: i32,
    master: Buffer,
    wrapped: Buffer,
    value: Buffer,
) -> Result<Buffer> {
    let mut bytes = aicos_vault::open(&row.row(), version, &master, &wrapped, &value)
        .map_err(|e| Error::from_reason(e.to_string()))?;
    // The Node adapter wipes this buffer after validating and decoding the text.
    Ok(std::mem::take(&mut *bytes).into())
}

#[napi]
pub fn rewrap_vault(
    row: SecretBinding,
    from: i32,
    old: Buffer,
    to: i32,
    new_key: Buffer,
    wrapped: Buffer,
) -> Result<Buffer> {
    aicos_vault::rewrap(&row.row(), from, &old, to, &new_key, &wrapped)
        .map(Into::into)
        .map_err(|e| Error::from_reason(e.to_string()))
}

#[napi]
pub struct NativeCursorCodec(aicos_api_core::CursorCodec);
#[napi]
impl NativeCursorCodec {
    #[napi(constructor)]
    pub fn new(key: String) -> Self {
        Self(aicos_api_core::CursorCodec::new(key.as_bytes()))
    }
    #[napi]
    pub fn seal(&self, scope: String, json: String) -> String {
        self.0.seal(&scope, &json)
    }
    #[napi]
    pub fn open(&self, scope: String, token: String) -> Option<String> {
        self.0.open(&scope, &token)
    }
}

#[napi]
pub struct NativeRateLimiter(aicos_api_core::RateLimiter);
#[napi]
impl NativeRateLimiter {
    #[napi(constructor)]
    pub fn new(limit: u32, window_ms: i64) -> Self {
        Self(aicos_api_core::RateLimiter::new(limit, window_ms))
    }
    #[napi]
    pub fn consume(&mut self, key: String, now: i64) -> bool {
        self.0.consume(&key, now)
    }
}

#[napi]
pub fn sign_work_envelope(json: String, key: String) -> String {
    aicos_api_core::envelope::sign(&json, key.as_bytes())
}

#[napi(object)]
pub struct VerifiedWorkEnvelope {
    pub run_id: String,
    pub tenant_id: String,
    pub exp: f64,
}

#[napi]
pub fn verify_work_envelope(token: String, key: String, now: f64) -> Result<VerifiedWorkEnvelope> {
    let env = aicos_api_core::envelope::verify(&token, key.as_bytes(), now)
        .map_err(Error::from_reason)?;
    Ok(VerifiedWorkEnvelope {
        run_id: env.run_id,
        tenant_id: env.tenant_id,
        exp: env.exp,
    })
}

#[napi]
pub fn serialize_model_request(
    provider: String,
    input: String,
    store: bool,
) -> napi::Result<String> {
    let provider = model_provider(&provider)?;
    aicos_models::serialize_request(provider, &input, store)
        .map_err(|_| napi::Error::from_reason("invalid model request"))
}

fn model_provider(s: &str) -> Result<aicos_models::Provider> {
    match s {
        "ollama" => Ok(aicos_models::Provider::Ollama),
        "openai-compatible" => Ok(aicos_models::Provider::Compatible),
        _ => Err(Error::from_reason("unknown model protocol")),
    }
}

#[napi(object)]
pub struct ModelReply {
    pub json: Option<String>,
    pub failure: Option<String>,
    pub message: Option<String>,
    pub response_id: Option<String>,
}

#[napi]
pub fn parse_model_reply(provider: String, body: String, priced: bool) -> Result<ModelReply> {
    use aicos_models::response::{Failure, decode};
    let mut reply = ModelReply {
        json: None,
        failure: None,
        message: None,
        response_id: None,
    };
    match decode(model_provider(&provider)?, &body, priced) {
        Ok(json) => reply.json = Some(json),
        Err(error) => {
            let (kind, message, id) = match error {
                Failure::Malformed => (
                    "malformed",
                    "model endpoint returned a malformed response",
                    None,
                ),
                Failure::Type(m) => ("type", m, None),
                Failure::Model(m, id) => ("model", m, id),
            };
            reply.failure = Some(kind.into());
            reply.message = Some(message.into());
            reply.response_id = id;
        }
    }
    Ok(reply)
}

#[napi]
pub fn strip_model_reasoning(
    text: napi::bindgen_prelude::Utf16String,
) -> napi::bindgen_prelude::Utf16String {
    aicos_models::response::strip_reasoning(&text).into()
}

/// Validate stored design tokens using the same grammar as version publication.
#[napi]
pub fn design_token_properties(tree: String) -> Result<String> {
    let tree =
        serde_json::from_str(&tree).map_err(|_| Error::from_reason("invalid design token JSON"))?;
    let result = aicos_api_core::design_tokens::flatten(&tree);
    let errors: Vec<_> = result
        .errors
        .into_iter()
        .map(|(path, message)| serde_json::json!({"path":path,"message":message}))
        .collect();
    Ok(serde_json::json!({"tokens":result.properties,"errors":errors}).to_string())
}
