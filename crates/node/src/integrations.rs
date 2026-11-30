use crate::outbound::NativeOutboundTransport;
use aicos_integrations::{events, rest};
use aicos_outbound::{Failure, policy::Policy};
use napi::{Error, Result, bindgen_prelude::Uint8Array};
use napi_derive::napi;

#[napi]
pub fn sign_integration_event(body: Uint8Array, timestamp: f64, secret: String) -> String {
    events::sign(&body, timestamp, secret.as_bytes())
}

#[napi]
pub fn verify_integration_event(
    body: Uint8Array,
    signature: Option<String>,
    timestamp: Option<String>,
    secret: String,
    now: f64,
    tolerance: f64,
) -> bool {
    events::verify(
        &body,
        signature.as_deref().unwrap_or_default(),
        timestamp.as_deref().unwrap_or_default(),
        secret.as_bytes(),
        now,
        tolerance,
    )
}

#[napi(object)]
pub struct QueryParam {
    pub key: String,
    pub value: String,
}

#[napi(object)]
#[derive(Default)]
pub struct RestReply {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: String,
    pub sha256: String,
    pub truncated: bool,
    pub host: Option<String>,
    pub failure: Option<String>,
    pub message: Option<String>,
}

impl RestReply {
    fn error(kind: &str, message: String) -> Self {
        Self {
            failure: Some(kind.into()),
            message: Some(message),
            ..Self::default()
        }
    }
}

impl From<Failure> for RestReply {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Refused(m) => Self::error("refused", m),
            Failure::Unavailable(m) => Self::error("transient", m),
            Failure::TooLarge(n) => {
                Self::error("overflow", format!("the response is larger than {n} bytes"))
            }
        }
    }
}

#[napi]
pub struct NativeScopedCall(rest::Call);
#[napi]
impl NativeScopedCall {
    #[napi(constructor)]
    pub fn new(
        base: String,
        globs: Vec<String>,
        method: String,
        path: String,
        query: Vec<QueryParam>,
    ) -> Result<Self> {
        let query = query
            .into_iter()
            .map(|p| (p.key, p.value))
            .collect::<Vec<_>>();
        rest::Call::prepare(&base, &globs, &method, &path, &query)
            .map(Self)
            .map_err(|e| {
                Error::from_reason(match e {
                    rest::ScopeError::Method => "method",
                    rest::ScopeError::Path => "path",
                    rest::ScopeError::Base => "base",
                    rest::ScopeError::Normalized => "normalized",
                })
            })
    }
    #[napi(getter)]
    pub fn url(&self) -> &str {
        self.0.url()
    }

    #[napi]
    pub async fn send(
        &self,
        transport: &NativeOutboundTransport,
        options: RestOptions,
    ) -> RestReply {
        match self
            .0
            .send(
                &transport.0,
                Policy {
                    allow_loopback: options.allow_loopback,
                    allow_private: options.allow_private,
                },
                options.token.as_deref(),
                options.json.map(String::into_bytes),
                options.has_json,
                u64::from(options.timeout_ms),
            )
            .await
        {
            Ok(r) => RestReply {
                status: r.status,
                content_type: r.content_type,
                body: r.body,
                sha256: r.sha256,
                truncated: r.truncated,
                ..Default::default()
            },
            Err(e) => e.into(),
        }
    }
}

#[napi(object)]
pub struct RestOptions {
    pub allow_loopback: bool,
    pub allow_private: bool,
    pub token: Option<String>,
    pub json: Option<String>,
    pub has_json: bool,
    pub timeout_ms: u32,
}

#[napi]
pub async fn probe_rest_connection(
    transport: &NativeOutboundTransport,
    base: String,
    allow_loopback: bool,
    allow_private: bool,
    token: Option<String>,
) -> RestReply {
    match rest::probe(
        &transport.0,
        &base,
        Policy {
            allow_loopback,
            allow_private,
        },
        token.as_deref(),
    )
    .await
    {
        Ok((host, status)) => RestReply {
            status,
            host: Some(host),
            ..Default::default()
        },
        Err(rest::ProbeError::InvalidUrl) => RestReply::error("url", "Invalid URL".into()),
        Err(rest::ProbeError::Network(f)) => f.into(),
        Err(rest::ProbeError::Credential(status)) => RestReply::error(
            "credential",
            format!("the service refused the credential (HTTP {status})"),
        ),
    }
}
