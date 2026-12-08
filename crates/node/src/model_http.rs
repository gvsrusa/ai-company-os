use aicos_models::http::{CancellationToken, Failure, Transport, request};
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use std::sync::Arc;

#[napi]
pub struct NativeModelTransport {
    transport: Arc<Transport>,
}

#[napi]
impl NativeModelTransport {
    #[napi(constructor)]
    pub fn new(roots: Vec<String>) -> napi::Result<Self> {
        let transport = Transport::new(&roots)
            .map_err(|_| napi::Error::from_reason("invalid model TLS trust configuration"))?;
        Ok(Self {
            transport: Arc::new(transport),
        })
    }
    #[napi]
    pub fn call(&self) -> NativeModelCall {
        NativeModelCall {
            cancel: CancellationToken::new(),
            transport: self.transport.clone(),
        }
    }
}

#[napi]
pub struct NativeModelCall {
    cancel: CancellationToken,
    transport: Arc<Transport>,
}
#[napi(object)]
pub struct ModelHttpReply {
    pub status: u32,
    pub body: Buffer,
    pub incomplete: bool,
    pub failure: Option<String>,
    pub retry_after: Option<String>,
}
#[napi]
impl NativeModelCall {
    #[napi]
    pub fn cancel(&self) {
        self.cancel.cancel();
    }
    #[napi]
    pub async fn send(
        &self,
        url: String,
        follow: bool,
        body: Option<String>,
        authorization: Option<String>,
    ) -> ModelHttpReply {
        match request(
            &self.transport,
            &url,
            follow,
            body,
            authorization,
            &self.cancel,
        )
        .await
        {
            Ok(r) => ModelHttpReply {
                status: r.status.into(),
                body: r.bytes.into(),
                incomplete: r.incomplete,
                failure: None,
                retry_after: r.retry_after,
            },
            Err(e) => ModelHttpReply {
                status: 0,
                body: vec![].into(),
                incomplete: false,
                retry_after: None,
                failure: Some(
                    match e {
                        Failure::Aborted => "aborted",
                        Failure::NotSent => "not_sent",
                        Failure::Unknown => "unknown",
                    }
                    .into(),
                ),
            },
        }
    }
}
