use aicos_push::Vapid;
use napi::{Error, Result, bindgen_prelude::Buffer};
use napi_derive::napi;

#[napi]
pub struct NativeVapid(Vapid);

#[napi]
impl NativeVapid {
    #[napi(getter)]
    pub fn public_key(&self) -> &str {
        &self.0.public_key
    }

    #[napi(getter)]
    pub fn subject(&self) -> &str {
        &self.0.subject
    }

    #[napi]
    pub fn authorization(&self, endpoint: String, now: i64) -> Result<String> {
        self.0
            .authorization(&endpoint, now)
            .map_err(|e| Error::from_reason(e.to_string()))
    }
}

#[napi]
pub fn load_push_vapid(
    public: String,
    private: String,
    subject: String,
) -> Result<Option<NativeVapid>> {
    Vapid::load(&public, &private, &subject)
        .map(|key| key.map(NativeVapid))
        .map_err(|e| Error::from_reason(e.to_string()))
}

#[napi]
pub fn encrypt_push_payload(
    plaintext: Buffer,
    point: String,
    auth: String,
    salt: Option<Buffer>,
    sender: Option<Buffer>,
) -> Result<Buffer> {
    aicos_push::encrypt(
        &plaintext,
        &point,
        &auth,
        salt.as_deref(),
        sender.as_deref(),
    )
    .map(Buffer::from)
    .map_err(|e| Error::from_reason(e.to_string()))
}

#[napi]
pub fn push_delivery_state(
    status: String,
    attempts: i32,
    retry: bool,
    response: Option<i32>,
    reason: Option<String>,
) -> Result<&'static str> {
    aicos_push::delivery::state(&status, reason.as_deref(), response, attempts, retry)
        .ok_or_else(|| Error::from_reason("invalid push delivery status"))
}

#[napi]
pub fn push_endpoint_digest(endpoint: String) -> String {
    aicos_push::endpoint_digest(&endpoint)
}
