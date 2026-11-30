use crate::http::Problem;
use anyhow::{Result, ensure};
use axum::http::HeaderMap;
use jsonwebtoken::{
    Algorithm, DecodingKey, Header, Validation, decode, decode_header,
    jwk::{AlgorithmParameters, EllipticCurve, Jwk, KeyOperations, PublicKeyUse},
};
use serde::Deserialize;
use serde_json::Value;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;

pub struct Verifier {
    pub issuer: String,
    audience: String,
    jwks: reqwest::Url,
    client: reqwest::Client,
    cache: Mutex<Option<(Instant, Vec<Jwk>)>>,
}

pub struct Principal {
    pub subject: String,
    pub display_name: String,
}

fn select(keys: &[Jwk], header: &Header) -> Option<DecodingKey> {
    let mut keys = keys.iter().filter(|k| {
        let meta = &k.common;
        let kind = match (&k.algorithm, header.alg) {
            (AlgorithmParameters::RSA(_), Algorithm::RS256 | Algorithm::PS256) => true,
            (AlgorithmParameters::EllipticCurve(ec), Algorithm::ES256) => {
                ec.curve == EllipticCurve::P256
            }
            _ => false,
        };
        kind && header
            .kid
            .as_ref()
            .is_none_or(|id| meta.key_id.as_ref() == Some(id))
            && meta
                .key_algorithm
                .as_ref()
                .is_none_or(|alg| *alg == header.alg.into())
            && meta
                .public_key_use
                .as_ref()
                .is_none_or(|u| *u == PublicKeyUse::Signature)
            && meta
                .key_operations
                .as_ref()
                .is_none_or(|ops| ops.contains(&KeyOperations::Verify))
    });
    let key = keys.next()?;
    if keys.next().is_some() {
        return None;
    }
    DecodingKey::from_jwk(key).ok()
}

impl Verifier {
    pub fn new(issuer: String, audience: String, jwks: String) -> Result<Self> {
        ensure!(
            !issuer.is_empty() && !audience.is_empty(),
            "OIDC issuer and audience are required"
        );
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self {
            issuer,
            audience,
            jwks: jwks.parse()?,
            client,
            cache: Mutex::new(None),
        })
    }

    async fn key(&self, header: &Header) -> Result<DecodingKey, Problem> {
        let mut cache = self.cache.lock().await;
        if let Some((fetched, keys)) = &*cache
            && fetched.elapsed() < Duration::from_secs(600)
        {
            if let Some(key) = select(keys, header) {
                return Ok(key);
            }
            if fetched.elapsed() < Duration::from_secs(30) {
                return Err(Problem::Unauthorized);
            }
        }
        let mut res = self
            .client
            .get(self.jwks.clone())
            .send()
            .await
            .map_err(|_| Problem::Internal)?;
        if !res.status().is_success() {
            return Err(Problem::Internal);
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|_| Problem::Internal)? {
            if bytes.len() + chunk.len() > 1024 * 1024 {
                return Err(Problem::Internal);
            }
            bytes.extend_from_slice(&chunk);
        }
        #[derive(Deserialize)]
        struct Set {
            keys: Vec<Value>,
        }
        let set: Set = serde_json::from_slice(&bytes).map_err(|_| Problem::Internal)?;
        // A provider can also publish unrelated key types for encryption.
        let keys: Vec<Jwk> = set
            .keys
            .into_iter()
            .filter_map(|v| serde_json::from_value(v).ok())
            .collect();
        let key = select(&keys, header);
        *cache = Some((Instant::now(), keys));
        key.ok_or(Problem::Unauthorized)
    }

    pub async fn verify(&self, headers: &HeaderMap) -> Result<Principal, Problem> {
        let token = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "))
            .ok_or(Problem::Unauthorized)?;
        if token
            .bytes()
            .any(|b| !(b.is_ascii_alphanumeric() || b"-_.".contains(&b)))
        {
            return Err(Problem::Unauthorized);
        }
        let header = decode_header(token).map_err(|_| Problem::Unauthorized)?;
        if !matches!(
            header.alg,
            Algorithm::RS256 | Algorithm::ES256 | Algorithm::PS256
        ) {
            return Err(Problem::Unauthorized);
        }
        let key = self.key(&header).await?;
        let mut validation = Validation::new(header.alg);
        validation.set_issuer(&[&self.issuer]);
        validation.set_audience(&[&self.audience]);
        validation.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
        validation.leeway = 30;
        validation.validate_nbf = true;
        let claims = decode::<Value>(token, &key, &validation)
            .map_err(|_| Problem::Unauthorized)?
            .claims;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Problem::Internal)?
            .as_secs() as f64;
        if claims["iss"].as_str() != Some(self.issuer.as_str())
            || !claims.get("iat").is_some_and(Value::is_number)
            || !claims["exp"].as_f64().is_some_and(|exp| exp > now - 30.0)
            || claims
                .get("nbf")
                .is_some_and(|v| !v.as_f64().is_some_and(|n| n <= now + 30.0))
        {
            return Err(Problem::Unauthorized);
        }
        let subject = claims["sub"]
            .as_str()
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 255)
            .ok_or(Problem::Unauthorized)?;
        let display_name = ["name", "preferred_username", "email"]
            .iter()
            .filter_map(|n| claims[n].as_str())
            .find(|s| !s.trim().is_empty())
            .unwrap_or(subject);
        Ok(Principal {
            subject: subject.into(),
            display_name: display_name.into(),
        })
    }
}
