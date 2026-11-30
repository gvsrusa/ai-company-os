use aicos_integrations::{Connector, Failure};
use aicos_outbound::{Failure as NetworkFailure, policy::Policy};
use napi::{Error, Result, bindgen_prelude::Utf16String};
use napi_derive::napi;

#[derive(Default)]
#[napi(object)]
pub struct ReadonlyReply {
    pub failure: Option<String>,
    pub message: Option<String>,
    pub login: Option<String>,
    pub columns: Vec<String>,
    pub rows: Vec<String>,
    pub truncated: bool,
}
impl From<Failure> for ReadonlyReply {
    fn from(failure: Failure) -> Self {
        let (kind, message) = match failure {
            Failure::Refused(m) => ("query", m),
            Failure::Unavailable(m) => ("database", m),
            Failure::Network(NetworkFailure::Refused(m)) => ("network", m),
            Failure::Network(NetworkFailure::Unavailable(m)) => ("outbound", m),
            Failure::Network(NetworkFailure::TooLarge(_)) => {
                ("outbound", "could not resolve the database host".into())
            }
        };
        Self {
            failure: Some(kind.into()),
            message: Some(message),
            ..Self::default()
        }
    }
}

#[napi]
pub struct NativeReadonlyPostgres(Connector);
#[napi]
impl NativeReadonlyPostgres {
    #[napi(constructor)]
    pub fn new(roots: Vec<String>) -> Result<Self> {
        Connector::new(&roots)
            .map(Self)
            .map_err(|_| Error::from_reason("invalid PostgreSQL TLS configuration"))
    }
    #[napi]
    pub async fn query(
        &self,
        connection: String,
        allow_loopback: bool,
        allow_private: bool,
        query: String,
        row_cap: u32,
        max_bytes: u32,
    ) -> ReadonlyReply {
        match self
            .0
            .query(
                &connection,
                Policy {
                    allow_loopback,
                    allow_private,
                },
                &query,
                row_cap,
                max_bytes,
            )
            .await
        {
            Ok(result) => ReadonlyReply {
                columns: result.columns,
                rows: result.rows,
                truncated: result.truncated,
                ..Default::default()
            },
            Err(e) => e.into(),
        }
    }
    #[napi]
    pub async fn verify(
        &self,
        connection: String,
        allow_loopback: bool,
        allow_private: bool,
    ) -> ReadonlyReply {
        match self
            .0
            .verify(
                &connection,
                Policy {
                    allow_loopback,
                    allow_private,
                },
            )
            .await
        {
            Ok(login) => ReadonlyReply {
                login: Some(login),
                ..Default::default()
            },
            Err(e) => e.into(),
        }
    }
}

#[napi]
pub fn integration_csv(rows: Vec<Vec<Utf16String>>) -> Utf16String {
    aicos_integrations::data::csv(&rows).into()
}
