//! ADR-0195: this installation's own identity. On first start the worker generates an Ed25519
//! key, enrolls it once with the pool token and keeps the key and the installation id in a file
//! readable only by its user. Every control-plane call then carries a short-lived credential the
//! worker obtains by signing a single-use server challenge; it rotates the credential well before
//! it expires. A revoked installation is refused a credential and stops: it never re-enrolls on
//! its own (its key is retired for good).
use crate::config::{Config, VERSION};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, StatusCode};
use ring::{
    rand::SystemRandom,
    signature::{Ed25519KeyPair, KeyPair},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{path::Path, time::Duration};
use tokio::{sync::Mutex, time::Instant};

/// The control plane no longer issues this installation a credential (revoked, or its pool).
#[derive(Debug)]
pub struct Rejected;
impl std::fmt::Display for Rejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the installation credential was rejected (installation or pool revoked?)")
    }
}
impl std::error::Error for Rejected {}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Saved {
    /// Null until the control plane confirmed the enrollment (a crash in between re-enrolls the
    /// same key, which the control plane answers with the same installation).
    installation_id: Option<uuid::Uuid>,
    /// PKCS#8 v2 document of the Ed25519 key, base64url.
    private_key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Enrolled {
    installation_id: uuid::Uuid,
    #[allow(dead_code)]
    pool_id: uuid::Uuid,
    #[allow(dead_code)]
    tenant_id: uuid::Uuid,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Challenge {
    challenge: String,
    #[allow(dead_code)]
    expires_in_seconds: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Credential {
    token: String,
    #[allow(dead_code)]
    expires_at: String,
    expires_in_seconds: u64,
}

pub struct Installation {
    pub id: uuid::Uuid,
    key: Ed25519KeyPair,
    /// The current credential and when to rotate it.
    credential: Mutex<Option<(String, Instant)>>,
}

/// The exact bytes signed to obtain a credential (mirrors the API).
pub fn signed_message(installation: &uuid::Uuid, challenge: &str) -> String {
    format!("aicos-installation-credential/v1\n{installation}\n{challenge}")
}

fn write_private(path: &Path, saved: &Saved) -> Result<()> {
    use std::io::Write;
    if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&tmp)?;
    file.write_all(&serde_json::to_vec(saved)?)?;
    file.sync_all()?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

impl Installation {
    /// Loads this installation's identity, enrolling it first when it has none yet. `None`: the
    /// control plane predates installation identity (the worker keeps using the pool token).
    pub async fn load_or_enroll(
        config: &Config,
        http: &Client,
        path: &Path,
    ) -> Result<Option<Self>> {
        let mut saved = match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice::<Saved>(&bytes)
                .with_context(|| format!("invalid installation file {}", path.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let doc = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new())
                    .map_err(|_| anyhow::anyhow!("could not generate an installation key"))?;
                let saved = Saved {
                    installation_id: None,
                    private_key: URL_SAFE_NO_PAD.encode(doc.as_ref()),
                };
                write_private(path, &saved)?;
                saved
            }
            Err(e) => return Err(e.into()),
        };
        let key = Ed25519KeyPair::from_pkcs8(&URL_SAFE_NO_PAD.decode(&saved.private_key)?)
            .map_err(|_| anyhow::anyhow!("invalid installation key in {}", path.display()))?;
        let id = match saved.installation_id {
            Some(id) => id,
            None => {
                let res = http
                    .post(config.api.join("/v1/worker-pools/installations")?)
                    .bearer_auth(&config.token)
                    .json(&json!({
                        "publicKey": URL_SAFE_NO_PAD.encode(key.public_key().as_ref()),
                        "version": VERSION,
                    }))
                    .timeout(Duration::from_secs(15))
                    .send()
                    .await
                    .context("enrollment request failed")?;
                match res.status() {
                    StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED => return Ok(None),
                    StatusCode::UNAUTHORIZED => bail!("the pool token was rejected (revoked?)"),
                    s if !s.is_success() => {
                        let body = res.text().await.unwrap_or_default();
                        bail!("enrollment refused with HTTP {s}: {body}")
                    }
                    _ => {}
                }
                let enrolled: Enrolled =
                    serde_json::from_slice(&crate::client::capped(res).await?)?;
                saved.installation_id = Some(enrolled.installation_id);
                write_private(path, &saved)?;
                enrolled.installation_id
            }
        };
        Ok(Some(Self {
            id,
            key,
            credential: Mutex::new(None),
        }))
    }

    /// The current credential, rotated when it is within a third of its lifetime (at least a
    /// minute) of expiring. Fails with [`Rejected`] when the control plane refuses one.
    pub async fn bearer(&self, http: &Client, api: &reqwest::Url) -> Result<String> {
        let mut current = self.credential.lock().await;
        if let Some((token, rotate_at)) = current.as_ref()
            && Instant::now() < *rotate_at
        {
            return Ok(token.clone());
        }
        let base = format!("/v1/worker-pools/installations/{}", self.id);
        let res = http
            .post(api.join(&format!("{base}/challenge"))?)
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .context("challenge request failed")?;
        if res.status() == StatusCode::UNAUTHORIZED {
            return Err(Rejected.into());
        }
        ensure!(
            res.status().is_success(),
            "challenge failed with HTTP {}",
            res.status()
        );
        let challenge: Challenge = serde_json::from_slice(&crate::client::capped(res).await?)?;
        let signature = self
            .key
            .sign(signed_message(&self.id, &challenge.challenge).as_bytes());
        let sent = Instant::now();
        let res = http
            .post(api.join(&format!("{base}/credentials"))?)
            .json(&json!({
                "challenge": challenge.challenge,
                "signature": URL_SAFE_NO_PAD.encode(signature.as_ref()),
            }))
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .context("credential request failed")?;
        if res.status() == StatusCode::UNAUTHORIZED {
            return Err(Rejected.into());
        }
        ensure!(
            res.status().is_success(),
            "credential failed with HTTP {}",
            res.status()
        );
        let credential: Credential = serde_json::from_slice(&crate::client::capped(res).await?)?;
        ensure!(
            credential.token.starts_with("aicos_inst_") && credential.expires_in_seconds >= 60,
            "invalid credential answer"
        );
        let life = credential.expires_in_seconds;
        let rotate_after = Duration::from_secs(life - (life / 3).max(60).min(life - 30));
        *current = Some((credential.token.clone(), sent + rotate_after));
        Ok(credential.token)
    }

    /// Drops the current credential so the next call obtains a fresh one.
    pub async fn forget(&self) {
        *self.credential.lock().await = None;
    }
}

#[cfg(test)]
#[path = "installation_tests.rs"]
mod installation_tests;
