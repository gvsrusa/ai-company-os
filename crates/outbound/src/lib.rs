//! Bounded outbound HTTP with a single, policy-checked resolution per connection.
pub mod policy;
pub mod tls;
use bytes::Bytes;
use http::{
    Method,
    header::{self, HeaderMap, HeaderName, HeaderValue},
};
use http_body_util::{BodyExt, Full};
use hyper_tls::HttpsConnector;
use hyper_util::{
    client::legacy::{
        Client,
        connect::{HttpConnector, dns::Name},
    },
    rt::TokioExecutor,
};
use native_tls::TlsConnector;
use policy::{Class, Policy, classify};
use std::{
    collections::HashMap,
    error::Error,
    net::{IpAddr, SocketAddr},
    time::Duration,
};
use url::Url;

// The HTTP connector has no system resolver. It may only connect to the host and addresses
// already checked against the policy for this request.
#[derive(Clone)]
struct PinnedHost {
    host: String,
    addresses: Vec<SocketAddr>,
}

impl tower_service::Service<Name> for PinnedHost {
    type Response = std::vec::IntoIter<SocketAddr>;
    type Error = std::io::Error;
    type Future = std::future::Ready<Result<Self::Response, Self::Error>>;
    fn poll_ready(
        &mut self,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), Self::Error>> {
        std::task::Poll::Ready(Ok(()))
    }
    fn call(&mut self, host: Name) -> Self::Future {
        std::future::ready(if self.host.eq_ignore_ascii_case(host.as_str()) {
            Ok(self.addresses.clone().into_iter())
        } else {
            Err(std::io::Error::other("unexpected integration authority"))
        })
    }
}

pub struct Transport {
    tls: TlsConnector,
}
pub struct Request {
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub policy: Policy,
    pub timeout_ms: u64,
    pub max_bytes: usize,
    pub truncate: bool,
    /// May be supplied by an embedding application's own DNS resolver. All answers are rechecked.
    pub resolved: Option<Vec<String>>,
}
pub struct Response {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
    pub truncated: bool,
}
#[derive(Debug)]
pub enum Failure {
    Refused(String),
    Unavailable(String),
    TooLarge(usize),
}

pub async fn resolve(
    host: &str,
    port: u16,
    policy: Policy,
    plain: bool,
    supplied: Option<&[String]>,
) -> Result<Vec<SocketAddr>, Failure> {
    let dns_failure = || Failure::Unavailable("could not resolve the target host".into());
    let addresses: Vec<(Class, SocketAddr)> = if let Ok(ip) = host.parse::<IpAddr>() {
        vec![(classify(host), SocketAddr::new(ip, port))]
    } else if let Some(list) = supplied {
        list.iter()
            .map(|s| {
                Ok((
                    classify(s),
                    SocketAddr::new(s.parse().map_err(|_| dns_failure())?, port),
                ))
            })
            .collect::<Result<_, Failure>>()?
    } else {
        tokio::net::lookup_host((host, port))
            .await
            .map_err(|_| dns_failure())?
            .map(|a| (classify(&a.ip().to_string()), a))
            .collect()
    };
    if addresses.is_empty() {
        return Err(dns_failure());
    }
    for (class, _) in &addresses {
        if !policy.admit(*class) {
            return Err(Failure::Refused(format!(
                "the target is a {} address, which integrations may not reach",
                class.name()
            )));
        }
    }
    if plain && addresses.iter().any(|(c, _)| *c == Class::Public) {
        return Err(Failure::Refused("public targets must use https".into()));
    }
    Ok(addresses.into_iter().map(|(_, addr)| addr).collect())
}

impl Transport {
    pub fn new(roots: &[String]) -> Result<Self, native_tls::Error> {
        Self::with_trust(&tls::Trust::explicit(roots)?)
    }
    pub fn with_trust(roots: &tls::Trust) -> Result<Self, native_tls::Error> {
        Ok(Self {
            tls: roots.builder().build()?,
        })
    }
    pub async fn send(&self, req: Request) -> Result<Response, Failure> {
        let timeout = req.timeout_ms;
        tokio::time::timeout(Duration::from_millis(timeout), self.execute(req))
            .await
            .map_err(|_| Failure::Unavailable(format!("no response within {timeout} ms")))?
    }
    async fn execute(&self, req: Request) -> Result<Response, Failure> {
        let mut url = Url::parse(&req.url)
            .map_err(|_| Failure::Refused("the target URL is not valid".into()))?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(Failure::Refused(
                "only http and https targets are supported".into(),
            ));
        }
        if !url.username().is_empty() || url.password().is_some() {
            return Err(Failure::Refused(
                "credentials in URLs are not allowed".into(),
            ));
        }
        let host = url
            .host_str()
            .ok_or_else(|| Failure::Refused("the target URL is not valid".into()))?
            .trim_matches(['[', ']']);
        let port = url
            .port_or_known_default()
            .ok_or_else(|| Failure::Refused("the target URL is not valid".into()))?;
        let pins = resolve(
            host,
            port,
            req.policy,
            url.scheme() == "http",
            req.resolved.as_deref(),
        )
        .await?;
        // Keep the original authority for Host, SNI and certificate validation. The connector only
        // gets the checked socket addresses. Fresh clients preclude cross-request connection reuse.
        let mut http = HttpConnector::new_with_resolver(PinnedHost {
            host: host.to_owned(),
            addresses: pins,
        });
        http.enforce_http(false);
        let connector = HttpsConnector::from((http, self.tls.clone().into()));
        let client = Client::builder(TokioExecutor::new())
            .pool_max_idle_per_host(0)
            .retry_canceled_requests(false)
            .build(connector);
        let method = Method::from_bytes(req.method.as_bytes())
            .map_err(|_| Failure::Unavailable("invalid request method".into()))?;
        let mut headers = HeaderMap::new();
        for (key, val) in req.headers {
            let name = HeaderName::from_bytes(key.as_bytes())
                .map_err(|_| Failure::Unavailable("invalid request header".into()))?;
            // HTTP/1 header values in the Node interface are Latin-1 octets.
            let bytes = val
                .chars()
                .map(|c| u8::try_from(c as u32))
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| Failure::Unavailable("invalid request header".into()))?;
            let value = HeaderValue::from_bytes(&bytes)
                .map_err(|_| Failure::Unavailable("invalid request header".into()))?;
            headers.insert(name, value);
        }
        headers
            .entry(header::CONNECTION)
            .or_insert(HeaderValue::from_static("close"));
        if let Some(body) = &req.body {
            headers.insert(header::CONTENT_LENGTH, HeaderValue::from(body.len()));
        }
        if req.body.is_none()
            && matches!(method, Method::POST | Method::PUT | Method::PATCH)
            && !headers.contains_key(header::TRANSFER_ENCODING)
        {
            headers
                .entry(header::CONTENT_LENGTH)
                .or_insert(HeaderValue::from_static("0"));
        }
        url.set_fragment(None);
        let mut request = http::Request::builder()
            .method(method)
            .uri(url.as_str())
            .body(Full::new(Bytes::from(req.body.unwrap_or_default())))
            .map_err(|_| Failure::Refused("the target URL is not valid".into()))?;
        *request.headers_mut() = headers;
        let response = client.request(request).await.map_err(connection_error)?;
        let status = response.status().as_u16();
        let headers = response_headers(response.headers());
        let mut stream = response.into_body();
        let mut body = Vec::new();
        let mut truncated = false;
        while let Some(frame) = stream.frame().await {
            let Ok(chunk) = frame.map_err(connection_error)?.into_data() else {
                continue;
            };
            let space = req.max_bytes - body.len();
            if chunk.len() > space {
                if !req.truncate {
                    return Err(Failure::TooLarge(req.max_bytes));
                }
                body.extend_from_slice(&chunk[..space]);
                truncated = true;
                break;
            }
            body.extend_from_slice(&chunk);
        }
        Ok(Response {
            status,
            headers,
            body,
            truncated,
        })
    }
}

fn response_headers(headers: &HeaderMap) -> HashMap<String, String> {
    headers
        .keys()
        .map(|k| {
            let values = headers.get_all(k).iter().map(|v| {
                v.as_bytes()
                    .iter()
                    .copied()
                    .map(char::from)
                    .collect::<String>()
            });
            let text = match k.as_str() {
                "age"
                | "authorization"
                | "content-length"
                | "content-type"
                | "etag"
                | "expires"
                | "from"
                | "host"
                | "if-modified-since"
                | "if-unmodified-since"
                | "last-modified"
                | "location"
                | "max-forwards"
                | "proxy-authorization"
                | "referer"
                | "retry-after"
                | "server"
                | "user-agent" => values.take(1).collect(),
                "cookie" => values.collect::<Vec<_>>().join("; "),
                _ => values.collect::<Vec<_>>().join(", "),
            };
            (k.as_str().to_owned(), text)
        })
        .collect()
}
fn connection_error(e: impl Error + 'static) -> Failure {
    // Avoid reporting request URLs or credentials from a transport error.
    let mut cause: Option<&(dyn Error + 'static)> = Some(&e);
    let mut code = "connection closed";
    while let Some(c) = cause {
        if let Some(io) = c.downcast_ref::<std::io::Error>() {
            use std::io::ErrorKind;
            code = match io.kind() {
                ErrorKind::ConnectionRefused => "ECONNREFUSED",
                ErrorKind::ConnectionReset => "ECONNRESET",
                ErrorKind::TimedOut => "ETIMEDOUT",
                ErrorKind::NetworkUnreachable => "ENETUNREACH",
                ErrorKind::HostUnreachable => "EHOSTUNREACH",
                _ => code,
            };
        }
        cause = c.source();
    }
    Failure::Unavailable(format!("connection failed: {code}"))
}

/// Allowed URLs for clients which implement the Fetch protocol.
pub fn fetch_url_allowed(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
        && !url.port().is_some_and(blocked_port)
}

// Fetch's bad-port list is part of the Fetch URL contract.
fn blocked_port(port: u16) -> bool {
    BLOCKED_PORTS.contains(&port)
}
const BLOCKED_PORTS: &[u16] = &[
    1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
    103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
    512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
    995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
    6669, 6679, 6697, 10080,
];
