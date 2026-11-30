use crate::outbound::NativeOutboundTransport;
use aicos_integrations::mcp::{self, Client, Error};
use aicos_outbound::policy::Policy;
use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;

#[napi(object)]
pub struct McpReply {
    pub json: Option<String>,
    pub failure: Option<String>,
    pub message: Option<Utf16String>,
}
impl From<Result<String, Error>> for McpReply {
    fn from(result: Result<String, Error>) -> Self {
        match result {
            Ok(json) => Self {
                json: Some(json),
                failure: None,
                message: None,
            },
            Err(error) => {
                let (kind, message) = match error {
                    Error::Protocol(m) => ("protocol", Utf16String::from(m)),
                    Error::InvalidTool => (
                        "type",
                        Utf16String::from(String::from(
                            "Cannot read properties of null (reading 'name')",
                        )),
                    ),
                    Error::Rpc(m) => ("protocol", Utf16String::from(m)),
                    Error::Transient(m) => ("transient", m.into()),
                    Error::Network(m) => ("network", m.into()),
                };
                Self {
                    json: None,
                    failure: Some(kind.into()),
                    message: Some(message),
                }
            }
        }
    }
}
#[napi]
pub fn parse_mcp_response(content_type: String, body: Utf16String, id: f64) -> McpReply {
    let body = String::from_utf16(&body).unwrap_or_else(|_| {
        // A JavaScript caller may supply literal unpaired surrogates inside a JSON string.
        // Escape them without turning an existing invalid escape into a valid string.
        use std::fmt::Write;
        let mut text = String::new();
        let mut escaped = false;
        for unit in char::decode_utf16(body.iter().copied()) {
            match unit {
                Ok(c) => {
                    text.push(c);
                    escaped = c == '\\' && !escaped;
                }
                Err(_) if escaped => {
                    text.push('\u{fffd}');
                    escaped = false;
                }
                Err(e) => write!(text, "\\u{:04x}", e.unpaired_surrogate()).expect("String write"),
            }
        }
        text
    });
    mcp::parse(&content_type, &body, id).into()
}

#[napi]
pub struct NativeMcpClient(Client);
#[napi]
impl NativeMcpClient {
    #[napi(constructor)]
    pub fn new(
        endpoint: String,
        token: Option<String>,
        allow_loopback: bool,
        allow_private: bool,
        timeout_ms: Option<u32>,
    ) -> Self {
        Self(Client::new(
            endpoint,
            token,
            Policy {
                allow_loopback,
                allow_private,
            },
            timeout_ms.map(u64::from),
        ))
    }
    #[napi]
    pub async fn connect(&self, transport: &NativeOutboundTransport) -> McpReply {
        self.0.connect(&transport.0).await.into()
    }
    #[napi]
    pub async fn list(&self, transport: &NativeOutboundTransport) -> McpReply {
        self.0.list(&transport.0).await.into()
    }
    #[napi]
    pub async fn call(
        &self,
        transport: &NativeOutboundTransport,
        name: String,
        arguments: String,
    ) -> McpReply {
        self.0.call(&transport.0, &name, &arguments).await.into()
    }
}
