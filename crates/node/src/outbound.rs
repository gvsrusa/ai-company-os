use aicos_outbound::{
    Failure, Request, Transport,
    policy::{Policy, classify},
};
use napi::{Error, Result, bindgen_prelude::Buffer};
use napi_derive::napi;
use std::collections::HashMap;

#[napi]
pub fn classify_integration_address(address: String) -> &'static str {
    classify(&address).name()
}

#[napi(object)]
pub struct ResolvedAddress {
    pub address: String,
    pub family: u32,
}
#[napi(object)]
pub struct ResolvedHost {
    pub addresses: Vec<ResolvedAddress>,
    pub failure: Option<String>,
    pub refused: bool,
}
#[napi]
pub async fn resolve_integration_host(
    host: String,
    allow_loopback: bool,
    allow_private: bool,
    plain: bool,
) -> ResolvedHost {
    let policy = Policy {
        allow_loopback,
        allow_private,
    };
    match aicos_outbound::resolve(&host, 0, policy, plain, None).await {
        Ok(list) => ResolvedHost {
            addresses: list
                .into_iter()
                .map(|a| {
                    let address = match a {
                        std::net::SocketAddr::V6(a) if a.scope_id() != 0 => {
                            format!("{}%{}", a.ip(), a.scope_id())
                        }
                        _ => a.ip().to_string(),
                    };
                    ResolvedAddress {
                        address,
                        family: if a.is_ipv4() { 4 } else { 6 },
                    }
                })
                .collect(),
            failure: None,
            refused: false,
        },
        Err(failure) => {
            let refused = matches!(&failure, Failure::Refused(_));
            let message = match failure {
                Failure::Refused(m) | Failure::Unavailable(m) => m,
                Failure::TooLarge(_) => "could not resolve the target host".into(),
            };
            ResolvedHost {
                addresses: vec![],
                failure: Some(message),
                refused,
            }
        }
    }
}

#[napi(object)]
pub struct RequestHeader {
    pub name: String,
    pub value: String,
}

#[napi(object)]
pub struct OutboundRequest {
    pub url: String,
    pub method: String,
    pub headers: Vec<RequestHeader>,
    pub body: Option<Buffer>,
    pub allow_loopback: bool,
    pub allow_private: bool,
    pub timeout_ms: u32,
    pub max_bytes: u32,
    pub truncate: bool,
    pub resolved: Option<Vec<String>>,
}
#[napi(object)]
pub struct OutboundReply {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: Buffer,
    pub truncated: bool,
    pub failure: Option<String>,
    pub message: Option<String>,
}
#[napi]
pub struct NativeOutboundTransport(pub(crate) Transport);
#[napi]
impl NativeOutboundTransport {
    #[napi(constructor)]
    pub fn new(roots: Vec<String>) -> Result<Self> {
        Transport::new(&roots)
            .map(Self)
            .map_err(|_| Error::from_reason("invalid integration TLS configuration"))
    }
    #[napi]
    pub async fn send(&self, req: OutboundRequest) -> OutboundReply {
        let result = self
            .0
            .send(Request {
                url: req.url,
                method: req.method,
                headers: req.headers.into_iter().map(|h| (h.name, h.value)).collect(),
                body: req.body.map(|b| b.to_vec()),
                policy: Policy {
                    allow_loopback: req.allow_loopback,
                    allow_private: req.allow_private,
                },
                timeout_ms: u64::from(req.timeout_ms),
                max_bytes: req.max_bytes as usize,
                truncate: req.truncate,
                resolved: req.resolved,
            })
            .await;
        match result {
            Ok(r) => OutboundReply {
                status: r.status,
                headers: r.headers,
                body: r.body.into(),
                truncated: r.truncated,
                failure: None,
                message: None,
            },
            Err(e) => {
                let (kind, msg) = match e {
                    Failure::Refused(m) => ("refused", m),
                    Failure::Unavailable(m) => ("transient", m),
                    Failure::TooLarge(n) => {
                        ("overflow", format!("the response is larger than {n} bytes"))
                    }
                };
                OutboundReply {
                    status: 0,
                    headers: HashMap::new(),
                    body: Vec::new().into(),
                    truncated: false,
                    failure: Some(kind.into()),
                    message: Some(msg),
                }
            }
        }
    }
}
