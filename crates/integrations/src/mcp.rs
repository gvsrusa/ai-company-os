//! Streamable HTTP client for the gateway's MCP initialization, discovery and invocation.
use super::rest::{RESPONSE_CAP, TIMEOUT_MS};
use crate::json_string as strings;
use aicos_outbound::{Failure, Request, Response, Transport, policy::Policy};
use serde_json::value::RawValue;
use std::{
    collections::HashMap,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use strings::{quote_units, short};

pub const VERSION: &str = "2025-06-18";
#[derive(Debug)]
pub enum Error {
    Protocol(String),
    Rpc(Vec<u16>),
    InvalidTool,
    Transient(String),
    Network(String),
}
impl Error {
    fn protocol(s: &str) -> Self {
        Self::Protocol(s.to_owned())
    }
}
impl From<Failure> for Error {
    fn from(e: Failure) -> Self {
        match e {
            Failure::Refused(m) => Self::Network(m),
            Failure::Unavailable(m) => Self::Transient(m),
            Failure::TooLarge(n) => {
                Self::Protocol(format!("the response is larger than {n} bytes"))
            }
        }
    }
}

type Fields<'a> = HashMap<strings::Key, &'a RawValue>;
fn fields(raw: &RawValue) -> Fields<'_> {
    serde_json::from_str(raw.get()).unwrap_or_default()
}
fn array(raw: &RawValue) -> Vec<&RawValue> {
    serde_json::from_str(raw.get()).unwrap_or_default()
}
fn text(raw: Option<&&RawValue>) -> Option<String> {
    raw.and_then(|v| serde_json::from_str(v.get()).ok())
}
fn object(raw: &RawValue) -> bool {
    raw.get().starts_with(['{', '['])
}
fn truthy(raw: &&RawValue) -> bool {
    let s = raw.get();
    match s.as_bytes().first() {
        Some(b'{' | b'[') => true,
        Some(b'"') => s != "\"\"",
        Some(b't') => true,
        _ => s.parse::<f64>().is_ok_and(|n| n != 0.0),
    }
}

fn short_string(raw: Option<&&RawValue>, limit: usize, default: &str) -> String {
    quote_units(&short(raw, limit, default))
}
fn quote(s: &str) -> String {
    serde_json::to_string(s).expect("JSON string")
}

// Validate every event, including events after the matched response. Batch envelopes
// flatten exactly one level. Arbitrary result objects pass back as their original JSON.
pub fn parse(content_type: &str, body: &str, id: f64) -> Result<String, Error> {
    let mut first: Option<String> = None;
    let mut consider = |data: &str, error: &str| -> Result<(), Error> {
        let raw: &RawValue = serde_json::from_str(data).map_err(|_| Error::protocol(error))?;
        if first.is_none() {
            let candidates = if raw.get().starts_with('[') {
                array(raw)
            } else {
                vec![raw]
            };
            for candidate in candidates {
                if fields(candidate)
                    .get("id")
                    .and_then(|v| v.get().parse::<f64>().ok())
                    == Some(id)
                {
                    first = Some(candidate.get().to_owned());
                    break;
                }
            }
        }
        Ok(())
    };
    if content_type.contains("text/event-stream") {
        let normalized = body.replace("\r\n", "\n");
        for event in normalized.split("\n\n") {
            let data = event
                .split('\n')
                .filter_map(|l| l.strip_prefix("data:"))
                .map(|v| v.strip_prefix(' ').unwrap_or(v))
                .collect::<Vec<_>>()
                .join("\n");
            if !data.is_empty() {
                consider(&data, "the MCP server sent a malformed event")?;
            }
        }
    } else {
        consider(body, "the MCP server sent malformed JSON")?;
    }
    let no_response = || Error::protocol("the MCP server sent no response");
    let matched = first.ok_or_else(no_response)?;
    let raw: &RawValue = serde_json::from_str(&matched).map_err(|_| no_response())?;
    let msg = fields(raw);
    if text(msg.get("jsonrpc")).as_deref() != Some("2.0") {
        return Err(no_response());
    }
    if let Some(err) = msg.get("error").filter(|v| object(v)) {
        let err = fields(err);
        let mut fmt = ryu_js::Buffer::new();
        let code = err
            .get("code")
            .and_then(|v| v.get().parse::<f64>().ok())
            .map(|n| fmt.format(n))
            .unwrap_or("");
        let mut message: Vec<u16> = format!("MCP error {code}: ").encode_utf16().collect();
        message.extend(short(err.get("message"), 300, "unknown"));
        while message.last().is_some_and(|&u| strings::is_space(u)) {
            message.pop();
        }
        return Err(Error::Rpc(message));
    }
    msg.get("result")
        .filter(|r| object(r))
        .map(|r| r.get().to_owned())
        .ok_or_else(|| Error::protocol("the MCP response has no result"))
}

#[derive(Default)]
struct Session {
    id: Option<String>,
    initialized: bool,
}
pub struct Client {
    endpoint: String,
    token: Option<String>,
    policy: Policy,
    timeout: u64,
    next_id: AtomicU64,
    session: Mutex<Session>,
}
impl Client {
    pub fn new(
        endpoint: String,
        token: Option<String>,
        policy: Policy,
        timeout: Option<u64>,
    ) -> Self {
        Self {
            endpoint,
            token,
            policy,
            timeout: timeout.unwrap_or(TIMEOUT_MS),
            next_id: AtomicU64::new(1),
            session: Mutex::default(),
        }
    }
    async fn post(&self, transport: &Transport, body: String) -> Result<Response, Error> {
        let mut headers = vec![
            ("content-type".into(), "application/json".into()),
            (
                "accept".into(),
                "application/json, text/event-stream".into(),
            ),
        ];
        {
            let session = self.session.lock().expect("MCP session");
            if session.initialized {
                headers.push(("mcp-protocol-version".into(), VERSION.into()));
            }
            if let Some(id) = &session.id {
                headers.push(("mcp-session-id".into(), id.clone()));
            }
        }
        if let Some(token) = self.token.as_deref().filter(|s| !s.is_empty()) {
            headers.push(("authorization".into(), format!("Bearer {token}")));
        }
        let res = transport
            .send(Request {
                url: self.endpoint.clone(),
                method: "POST".into(),
                headers,
                body: Some(body.into_bytes()),
                policy: self.policy,
                timeout_ms: self.timeout,
                max_bytes: RESPONSE_CAP,
                truncate: false,
                resolved: None,
            })
            .await?;
        let status = res.status;
        match status {
            300..400 => Err(Error::Protocol(format!(
                "the MCP server answered with a redirect (HTTP {status})"
            ))),
            401 | 403 => Err(Error::Protocol(format!(
                "the MCP server refused the credential (HTTP {status})"
            ))),
            429 | 500.. => Err(Error::Transient(format!(
                "the MCP server is unavailable (HTTP {status})"
            ))),
            400.. => Err(Error::Protocol(format!(
                "the MCP server rejected the request (HTTP {status})"
            ))),
            _ => Ok(res),
        }
    }
    async fn rpc(
        &self,
        transport: &Transport,
        method: &str,
        params: &str,
    ) -> Result<String, Error> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let reply = self
            .post(
                transport,
                format!(
                    r#"{{"jsonrpc":"2.0","id":{id},"method":{},"params":{params}}}"#,
                    quote(method)
                ),
            )
            .await?;
        if let Some(session) = reply.headers.get("mcp-session-id").filter(|s| {
            (1..=200).contains(&s.len()) && s.bytes().all(|b| (0x21..=0x7e).contains(&b))
        }) {
            self.session.lock().expect("MCP session").id = Some(session.clone());
        }
        parse(
            reply
                .headers
                .get("content-type")
                .map(String::as_str)
                .unwrap_or(""),
            &String::from_utf8_lossy(&reply.body),
            id as f64,
        )
    }
    pub async fn connect(&self, transport: &Transport) -> Result<String, Error> {
        let result=self.rpc(transport,"initialize",r#"{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"aicos-tool-gateway","version":"1.0.0"}}"#).await?;
        let value: &RawValue = serde_json::from_str(&result).expect("validated result");
        let result = fields(value);
        let capabilities = result
            .get("capabilities")
            .map(|c| fields(c))
            .unwrap_or_default();
        if !capabilities.get("tools").is_some_and(truthy) {
            return Err(Error::protocol("the MCP server does not offer tools"));
        }
        self.session.lock().expect("MCP session").initialized = true;
        let res = self
            .post(
                transport,
                r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#.to_owned(),
            )
            .await?;
        if !matches!(res.status, 200 | 202 | 204) {
            return Err(Error::Protocol(format!(
                "the MCP server did not accept initialization (HTTP {})",
                res.status
            )));
        }
        let info = result
            .get("serverInfo")
            .map(|r| fields(r))
            .unwrap_or_default();
        Ok(format!(
            r#"{{"serverName":{},"serverVersion":{},"protocolVersion":{}}}"#,
            short_string(info.get("name"), 100, "unknown"),
            short_string(info.get("version"), 50, "unknown"),
            short_string(result.get("protocolVersion"), 20, "")
        ))
    }
    pub async fn list(&self, transport: &Transport) -> Result<String, Error> {
        let mut tools = vec![];
        let mut params = "{}".to_owned();
        for _ in 0..10 {
            let result = self.rpc(transport, "tools/list", &params).await?;
            let raw: &RawValue = serde_json::from_str(&result).expect("validated result");
            let fields_result = fields(raw);
            for t in fields_result
                .get("tools")
                .map(|r| array(r))
                .unwrap_or_default()
            {
                if t.get() == "null" {
                    return Err(Error::InvalidTool);
                }
                let t = fields(t);
                let Some(n) = text(t.get("name")) else {
                    continue;
                };
                if !(1..=64).contains(&n.len())
                    || !n
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
                {
                    continue;
                }
                let schema = t
                    .get("inputSchema")
                    .filter(|s| s.get().starts_with('{'))
                    .map_or(r#"{"type":"object","properties":{}}"#, |s| s.get());
                tools.push(format!(
                    r#"{{"name":{},"description":{},"inputSchema":{schema}}}"#,
                    quote(&n),
                    short_string(t.get("description"), 1000, "")
                ));
                if tools.len() >= 100 {
                    break;
                }
            }
            if tools.len() >= 100 {
                break;
            }
            let Some(cursor) = fields_result
                .get("nextCursor")
                .filter(|s| s.get().starts_with('"') && s.get() != "\"\"")
            else {
                break;
            };
            params = format!(
                r#"{{"cursor":{}}}"#,
                quote_units(&strings::units(cursor.get()))
            );
        }
        Ok(format!("[{}]", tools.join(",")))
    }
    pub async fn call(
        &self,
        transport: &Transport,
        name: &str,
        args: &str,
    ) -> Result<String, Error> {
        let args: &RawValue = serde_json::from_str(args)
            .map_err(|_| Error::protocol("invalid MCP tool arguments"))?;
        let params = format!(r#"{{"name":{},"arguments":{}}}"#, quote(name), args.get());
        let result = self.rpc(transport, "tools/call", &params).await?;
        let raw: &RawValue = serde_json::from_str(&result).expect("validated result");
        let r = fields(raw);
        let error = r.get("isError").is_some_and(|s| s.get() == "true");
        let content = r
            .get("content")
            .filter(|s| s.get().starts_with('['))
            .map_or("[]", |s| s.get());
        let structured = r.get("structuredContent").map_or_else(String::new, |s| {
            format!(r#","structuredContent":{}"#, s.get())
        });
        Ok(format!(
            r#"{{"isError":{error},"content":{content}{structured}}}"#
        ))
    }
}
