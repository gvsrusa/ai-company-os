use super::super::sha256;
use crate::http::Problem;
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use openssl::{bn::BigNumContext, ec::PointConversionForm, nid::Nid, pkey::PKey};
use serde_json::{Value, json};
use std::{env, sync::OnceLock};
use zeroize::Zeroizing;

pub struct Signing {
    issuer: String,
    key_variable: String,
    key: OnceLock<Key>,
}
struct Key {
    kid: String,
    jwk: Value,
    private: EncodingKey,
    public: jsonwebtoken::DecodingKey,
}
impl Signing {
    pub fn from_env(oidc_issuer: &str) -> Result<Self> {
        let issuer = env::var("SERVICE_TOKEN_ISSUER").unwrap_or_else(|_| "aicos".into());
        ensure!(
            !issuer.is_empty() && issuer.trim_end_matches('/') != oidc_issuer.trim_end_matches('/'),
            "SERVICE_TOKEN_ISSUER must be nonempty and differ from OIDC_ISSUER"
        );
        let reference = env::var("SERVICE_TOKEN_SIGNING_KEY_REF")
            .unwrap_or_else(|_| "env:SERVICE_TOKEN_SIGNING_KEY".into());
        let variable = reference.strip_prefix("env:").unwrap_or("");
        ensure!(
            !variable.is_empty()
                && variable
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_'),
            "invalid SERVICE_TOKEN_SIGNING_KEY_REF"
        );
        Ok(Self {
            issuer,
            key_variable: variable.into(),
            key: OnceLock::new(),
        })
    }
    fn load(&self) -> Result<&Key, Problem> {
        if let Some(k) = self.key.get() {
            return Ok(k);
        }
        let missing = || {
            Problem::NotReadyDetail(
                "Service token signing is not configured on this server.".into(),
            )
        };
        if !(3..=64).contains(&self.key_variable.len())
            || !self.key_variable.as_bytes()[0].is_ascii_uppercase()
        {
            return Err(missing());
        }
        let pem = Zeroizing::new(env::var(&self.key_variable).map_err(|_| missing())?);
        if pem.is_empty() {
            return Err(missing());
        }
        let normalized = Zeroizing::new(pem.replace("\\n", "\n"));
        let pkey =
            PKey::private_key_from_pem(normalized.as_bytes()).map_err(|_| Problem::Internal)?;
        let ec = pkey.ec_key().map_err(|_| Problem::Internal)?;
        if ec.group().curve_name() != Some(Nid::X9_62_PRIME256V1) {
            return Err(Problem::Internal);
        }
        let mut ctx = BigNumContext::new().map_err(|_| Problem::Internal)?;
        let point = ec
            .public_key()
            .to_bytes(ec.group(), PointConversionForm::UNCOMPRESSED, &mut ctx)
            .map_err(|_| Problem::Internal)?;
        if point.len() != 65 {
            return Err(Problem::Internal);
        }
        let mut jwk = json!({"kty":"EC","x":URL_SAFE_NO_PAD.encode(&point[1..33]),"y":URL_SAFE_NO_PAD.encode(&point[33..]),"crv":"P-256"});
        let kid = sha256(&jwk.to_string())[7..23].to_owned();
        jwk["kid"] = json!(kid);
        jwk["alg"] = json!("ES256");
        jwk["use"] = json!("sig");
        let der = Zeroizing::new(pkey.private_key_to_pkcs8().map_err(|_| Problem::Internal)?);
        let _ = self.key.set(Key {
            kid,
            jwk,
            private: EncodingKey::from_ec_der(&der),
            public: jsonwebtoken::DecodingKey::from_ec_der(&point),
        });
        self.key.get().ok_or(Problem::Internal)
    }
    pub(super) fn is_issuer(&self, claims: &Value) -> bool {
        claims["iss"].as_str() == Some(self.issuer.as_str())
    }
    pub(super) fn verify(&self, token: &str) -> Result<Value, Problem> {
        let key = self.load()?;
        let mut validation = jsonwebtoken::Validation::new(Algorithm::ES256);
        validation.set_required_spec_claims(&["sub", "aud", "exp", "iat", "iss"]);
        validation.set_issuer(&[&self.issuer]);
        validation.validate_aud = false; // The build audience must match the signed subject, checked by the caller.
        validation.validate_nbf = true;
        validation.leeway = 0;
        let jwt = jsonwebtoken::decode::<Value>(token, &key.public, &validation)
            .map_err(|_| Problem::Unauthorized)?;
        let typ = jwt.header.typ.as_deref().unwrap_or("").to_ascii_lowercase();
        if !matches!(typ.as_str(), "at+jwt" | "application/at+jwt")
            || !jwt.claims["iat"].is_number()
            || !jwt.claims["exp"]
                .as_f64()
                .is_some_and(|s| s > chrono::Utc::now().timestamp() as f64)
        {
            return Err(Problem::Unauthorized);
        }
        Ok(jwt.claims)
    }
    pub(super) fn jwks(&self) -> Result<Value, Problem> {
        Ok(json!({"keys":[self.load()?.jwk]}))
    }
    pub(super) fn token(&self, mut claims: Value, app: &str, aud: &str) -> Result<Value, Problem> {
        let key = self.load()?;
        let mut header = Header::new(Algorithm::ES256);
        header.kid = Some(key.kid.clone());
        header.typ = Some("at+jwt".into());
        let now = chrono::Utc::now().timestamp();
        claims["iss"] = json!(self.issuer);
        claims["sub"] = json!(format!("application:{app}"));
        claims["aud"] = json!(aud);
        claims["iat"] = json!(now);
        claims["exp"] = json!(now + 300);
        claims["jti"] = json!(super::super::service_credentials::random::<12>()?);
        let token =
            jsonwebtoken::encode(&header, &claims, &key.private).map_err(|_| Problem::Internal)?;
        Ok(
            json!({"access_token":token,"token_type":"Bearer","expires_in":300,"scope":claims["scope"]}),
        )
    }
}
