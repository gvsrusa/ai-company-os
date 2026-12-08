//! Credentialed completion and receipt requests return redirects. Ollama follows them without credentials.
use reqwest::{Certificate, Client, Url};
use std::{error::Error, io::ErrorKind, sync::OnceLock, time::Duration};
pub use tokio_util::sync::CancellationToken;

pub struct Transport {
    roots: Vec<Certificate>,
    manual: OnceLock<Result<Client, reqwest::Error>>,
    follow: OnceLock<Result<Client, reqwest::Error>>,
}

use aicos_outbound::fetch_url_allowed as valid_url;

impl Transport {
    /// Use the embedding process's configured trust anchors, including deployment-specific CAs.
    pub fn new(pem_roots: &[String]) -> Result<Self, reqwest::Error> {
        let roots = pem_roots
            .iter()
            .map(|pem| Certificate::from_pem(pem.as_bytes()))
            .collect::<Result<_, _>>()?;
        Ok(Self {
            roots,
            manual: OnceLock::new(),
            follow: OnceLock::new(),
        })
    }

    fn client(&self, follow: bool) -> Result<&Client, ()> {
        let slot = if follow { &self.follow } else { &self.manual };
        slot.get_or_init(|| {
            let redirects = if follow {
                reqwest::redirect::Policy::custom(|attempt| {
                    if attempt.previous().len() > 20 || !valid_url(attempt.url()) {
                        attempt.error("invalid model endpoint redirect")
                    } else {
                        attempt.follow()
                    }
                })
            } else {
                reqwest::redirect::Policy::none()
            };
            let mut builder = Client::builder()
                .no_proxy()
                .user_agent("node")
                .referer(false)
                .redirect(redirects)
                .retry(reqwest::retry::never())
                .connect_timeout(Duration::from_secs(10));
            builder = builder.tls_built_in_root_certs(false);
            for root in &self.roots {
                builder = builder.add_root_certificate(root.clone());
            }
            builder.build()
        })
        .as_ref()
        .map_err(|_| ())
    }
}

pub struct Reply {
    pub status: u16,
    pub bytes: Vec<u8>,
    pub incomplete: bool,
    /// `Retry-After` of a 429, as sent (at most 64 characters; key-group backoff, ADR-0225).
    pub retry_after: Option<String>,
}

#[derive(Clone, Copy)]
pub enum Failure {
    Aborted,
    NotSent,
    Unknown,
}

fn failure(e: reqwest::Error) -> Failure {
    if e.is_connect() {
        let mut source = e.source();
        while let Some(s) = source {
            if let Some(io) = s.downcast_ref::<std::io::Error>()
                && matches!(
                    io.kind(),
                    ErrorKind::ConnectionRefused
                        | ErrorKind::HostUnreachable
                        | ErrorKind::NetworkUnreachable
                        | ErrorKind::TimedOut
                )
            {
                return Failure::NotSent;
            }
            // hyper-util's resolver errors prove that a connection was never established.
            if s.to_string() == "dns error" {
                return Failure::NotSent;
            }
            source = s.source();
        }
        if e.is_timeout() {
            return Failure::NotSent;
        }
    }
    Failure::Unknown
}

pub async fn request(
    transport: &Transport,
    url: &str,
    follow: bool,
    body: Option<String>,
    authorization: Option<String>,
    cancel: &CancellationToken,
) -> Result<Reply, Failure> {
    let url = Url::parse(url).map_err(|_| Failure::Unknown)?;
    if !valid_url(&url) {
        return Err(Failure::Unknown);
    }
    let client = transport
        .client(follow && authorization.is_none())
        .map_err(|_| Failure::Unknown)?;
    let mut request = if let Some(body) = body {
        client
            .post(url)
            .header("content-type", "application/json")
            .body(body)
    } else {
        client.get(url)
    };
    if let Some(value) = authorization {
        request = request.header("authorization", value);
    }
    let response = tokio::select! {biased; _=cancel.cancelled()=>return Err(Failure::Aborted),res=request.send()=>res.map_err(failure)?};
    let status = response.status();
    let mut reply = Reply {
        status: status.as_u16(),
        bytes: vec![],
        incomplete: false,
        retry_after: (status.as_u16() == 429)
            .then(|| response.headers().get("retry-after"))
            .flatten()
            .and_then(|v| v.to_str().ok())
            .map(|v| v.chars().take(64).collect()),
    };
    if status.is_success() {
        let bytes =
            tokio::select! {biased; _=cancel.cancelled()=>None,bytes=response.bytes()=>bytes.ok()};
        match bytes {
            Some(bytes) => reply.bytes = bytes.to_vec(),
            None => reply.incomplete = true,
        }
    }
    Ok(reply)
}
