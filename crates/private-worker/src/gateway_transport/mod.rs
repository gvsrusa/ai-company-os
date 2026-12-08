//! ADR-0241 (Cowork 12c): the private worker's outbound side of a remote OpenClaw gateway route.
//! An operator carries the one-time pairing text to this host (`AICOS_GATEWAY_PAIRING`); the
//! worker opens its own TLS connection to the approved endpoint, observes the peer certificate
//! (the chain and host name verified against the host's trust store) and claims the challenge
//! with its installation credential. At the heartbeat's scheduling point it reconnects each paired
//! route and reports what it observed, against the route's pinned revision and generations.
//!
//! Nothing here speaks the OpenClaw protocol or forwards work: live remote use is not qualified,
//! so the claim reports no protocol, build, modes or capabilities (never invented), and nothing
//! is dispatched to a peer. Only raw TLS is opened, so a redirect can never be followed.
use crate::client::Platform;
use anyhow::{Context, Result, bail};
use reqwest::StatusCode;
use serde_json::{Value, json};
use std::{
    net::{TcpStream, ToSocketAddrs},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

const CONNECT: Duration = Duration::from_secs(10);

/// `aicos-gateway-pair/v1 {installation} {challenge} {endpoint} {nonce}`.
#[derive(Debug, PartialEq, Eq)]
pub struct Pairing {
    pub installation: uuid::Uuid,
    pub challenge: uuid::Uuid,
    pub endpoint: String,
    pub nonce: String,
}

impl Pairing {
    pub fn parse(text: &str) -> Result<Self> {
        let parts: Vec<&str> = text.split_whitespace().collect();
        let [tag, installation, challenge, endpoint, nonce] = parts[..] else {
            bail!("the pairing text has five fields");
        };
        if tag != "aicos-gateway-pair/v1" {
            bail!("not a v1 gateway pairing text");
        }
        if !endpoint.starts_with("wss://") {
            bail!("the pairing endpoint is not wss://");
        }
        if nonce.len() != 43
            || !nonce
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            bail!("the pairing nonce is malformed");
        }
        Ok(Self {
            installation: installation.parse().context("installation ID")?,
            challenge: challenge.parse().context("challenge ID")?,
            endpoint: endpoint.to_owned(),
            nonce: nonce.to_owned(),
        })
    }
}

fn sha256(bytes: &[u8]) -> String {
    let d = ring::digest::digest(&ring::digest::SHA256, bytes);
    let hex: String = d.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    format!("sha256:{hex}")
}

/// Host and port of a `wss://` endpoint (443 when absent).
fn target(endpoint: &str) -> Result<(String, u16)> {
    let url = reqwest::Url::parse(endpoint).context("endpoint")?;
    if url.scheme() != "wss" {
        bail!("only wss:// endpoints are connected");
    }
    let host = url.host_str().context("endpoint host")?.to_owned();
    Ok((host, url.port().unwrap_or(443)))
}

/// What one outbound TLS connection observed.
#[derive(Debug)]
pub enum Observed {
    Peer(String),
    Unreachable(String),
}

/// One outbound TLS handshake to the endpoint; the identity is the leaf certificate's digest.
pub async fn observe(endpoint: &str) -> Result<Observed> {
    let (host, port) = target(endpoint)?;
    tokio::task::spawn_blocking(move || {
        let addr = match (host.as_str(), port)
            .to_socket_addrs()
            .map(|mut a| a.next())
        {
            Ok(Some(a)) => a,
            Ok(None) | Err(_) => return Ok(Observed::Unreachable("name not resolved".into())),
        };
        let tcp = match TcpStream::connect_timeout(&addr, CONNECT) {
            Ok(t) => t,
            Err(e) => return Ok(Observed::Unreachable(e.kind().to_string())),
        };
        tcp.set_read_timeout(Some(CONNECT))?;
        tcp.set_write_timeout(Some(CONNECT))?;
        let tls = native_tls::TlsConnector::new()?;
        let stream = match tls.connect(&host, tcp) {
            Ok(s) => s,
            Err(e) => return Ok(Observed::Unreachable(format!("TLS handshake failed: {e}"))),
        };
        match stream.peer_certificate()? {
            Some(cert) => Ok(Observed::Peer(sha256(&cert.to_der()?))),
            None => Ok(Observed::Unreachable(
                "the peer presented no certificate".into(),
            )),
        }
    })
    .await?
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Claims the pairing text's challenge after observing the peer.
pub async fn claim(api: &Platform, pairing: &Pairing) -> Result<Value> {
    let Some(installation) = &api.installation else {
        bail!("only an enrolled installation pairs a gateway");
    };
    if installation.id != pairing.installation {
        bail!("this pairing text is for another installation");
    }
    let identity = match observe(&pairing.endpoint).await? {
        Observed::Peer(id) => id,
        Observed::Unreachable(why) => bail!("the gateway is unreachable: {why}"),
    };
    let body = json!({
        "challengeId": pairing.challenge,
        "nonce": pairing.nonce,
        "endpoint": pairing.endpoint,
        "redirected": false,
        "peer": {"identity": identity, "identityKind": "tlsCertificate", "transport": "wss",
            "protocol": null, "build": null},
        "modes": [],
        "capabilities": [],
        "observedAt": now(),
    });
    let res = api
        .post(
            &format!(
                "/v1/worker-pools/installations/{}/gateway-claims",
                installation.id
            ),
            &body,
            15,
        )
        .await?;
    let status = res.status();
    let answer: Value = res.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        bail!(
            "the claim was refused ({status}: {})",
            answer["code"].as_str().unwrap_or("unknown")
        );
    }
    Ok(answer)
}

/// Reconnects every paired route at most once per `every`, from the heartbeat's scheduling point.
pub struct Gateways {
    every: Duration,
    last: Mutex<Option<Instant>>,
    running: AtomicBool,
    unsupported: AtomicBool,
}

impl Gateways {
    pub fn new(every: Duration) -> Arc<Self> {
        Arc::new(Self {
            every,
            last: Mutex::new(None),
            running: AtomicBool::new(false),
            unsupported: AtomicBool::new(false),
        })
    }

    pub fn tick(self: &Arc<Self>, api: &Platform) {
        if api.installation.is_none() || self.unsupported.load(Ordering::SeqCst) {
            return;
        }
        {
            let mut last = self.last.lock().unwrap_or_else(|e| e.into_inner());
            if last.is_some_and(|t| t.elapsed() < self.every) {
                return;
            }
            if self.running.swap(true, Ordering::SeqCst) {
                return;
            }
            *last = Some(Instant::now());
        }
        let (me, api) = (self.clone(), api.clone());
        tokio::spawn(async move {
            if let Err(e) = me.reconnect(&api).await {
                log::warn!("gateway reconnect failed; will retry: {e:#}");
            }
            me.running.store(false, Ordering::SeqCst);
        });
    }

    async fn reconnect(&self, api: &Platform) -> Result<()> {
        let Some(installation) = &api.installation else {
            return Ok(());
        };
        let base = format!("/v1/worker-pools/installations/{}", installation.id);
        let res = api
            .http
            .get(api.config.api.join(&format!("{base}/gateways"))?)
            .bearer_auth(api.bearer().await?)
            .timeout(Duration::from_secs(10))
            .send()
            .await?;
        match res.status() {
            StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED => {
                self.unsupported.store(true, Ordering::SeqCst);
                return Ok(());
            }
            s if !s.is_success() => bail!("gateway routes refused with HTTP {s}"),
            _ => {}
        }
        let routes: Value = res.json().await?;
        for r in routes["routes"].as_array().into_iter().flatten() {
            let (outcome, identity) =
                match observe(r["endpoint"].as_str().unwrap_or_default()).await {
                    Ok(Observed::Peer(id)) => ("connected", Value::String(id)),
                    Ok(Observed::Unreachable(_)) | Err(_) => ("unreachable", Value::Null),
                };
            let body = json!({
                "peerId": r["peerId"], "revision": r["revision"], "generation": r["generation"],
                "installationGeneration": r["installationGeneration"], "outcome": outcome,
                "observedIdentity": identity, "observedAt": now(),
            });
            let res = api
                .post(&format!("{base}/gateway-connections"), &body, 10)
                .await?;
            if !res.status().is_success() {
                log::warn!(
                    "gateway connection report refused with HTTP {}",
                    res.status()
                );
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_text_is_parsed_strictly() {
        let i = "00000000-0000-4000-8000-000000000001";
        let c = "00000000-0000-4000-8000-000000000002";
        let n = "a".repeat(43);
        let ok = format!("aicos-gateway-pair/v1 {i} {c} wss://gw.example.com {n}\n");
        let p = Pairing::parse(&ok).unwrap();
        assert_eq!(p.endpoint, "wss://gw.example.com");
        assert_eq!(p.nonce, n);
        for bad in [
            format!("aicos-gateway-pair/v2 {i} {c} wss://gw.example.com {n}"),
            format!("aicos-gateway-pair/v1 {i} {c} ws://gw.example.com {n}"),
            format!("aicos-gateway-pair/v1 {i} {c} wss://gw.example.com short"),
            format!("aicos-gateway-pair/v1 {i} wss://gw.example.com {n}"),
            format!("aicos-gateway-pair/v1 nope {c} wss://gw.example.com {n}"),
        ] {
            assert!(Pairing::parse(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn targets_default_to_443_and_identities_are_digests() {
        assert_eq!(
            target("wss://gw.example.com").unwrap(),
            ("gw.example.com".into(), 443)
        );
        assert_eq!(
            target("wss://10.0.0.5:18789/x").unwrap(),
            ("10.0.0.5".into(), 18789)
        );
        assert!(target("https://gw.example.com").is_err());
        assert!(sha256(b"x").starts_with("sha256:") && sha256(b"x").len() == 71);
    }

    #[tokio::test]
    async fn an_unreachable_endpoint_is_observed_not_invented() {
        // A closed local port: nothing listens, so nothing is observed.
        let o = observe("wss://127.0.0.1:1").await.unwrap();
        assert!(matches!(o, Observed::Unreachable(_)));
    }
}
