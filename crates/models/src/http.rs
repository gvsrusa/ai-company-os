//! Credentialed completion and receipt requests return redirects. Ollama follows them without credentials.
use reqwest::{Certificate, Client, Url};
use std::{error::Error, io::ErrorKind, sync::OnceLock, time::Duration};
pub use tokio_util::sync::CancellationToken;

pub struct Transport {
    roots: Vec<Certificate>,
    manual: OnceLock<Result<Client, reqwest::Error>>,
    follow: OnceLock<Result<Client, reqwest::Error>>,
}

fn valid_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
        && !url.port().is_some_and(blocked_port)
}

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

// Fetch's bad-port list is part of the existing server-side model endpoint contract.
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
