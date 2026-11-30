//! Shared Temporal client configuration and spend-ledger worker availability.
mod ledger;
mod start;
use anyhow::{Result, ensure};
pub use ledger::{ExecutionService, WorkerState};
pub use start::StartFailure;
use std::{env, fs};
use temporalio_client::{
    Client, ClientOptions, ClientTlsOptions, Connection, ConnectionOptions, TlsOptions,
};
use url::Url;

pub fn value(name: &str) -> Option<String> {
    env::var(name).ok().filter(|s| !s.is_empty())
}

fn pem(name: &str, setting: &str) -> Result<Vec<u8>> {
    let text = if setting.contains("-----BEGIN") {
        setting.to_owned()
    } else {
        fs::read_to_string(setting).map_err(|_| anyhow::anyhow!("{name} could not be read"))?
    };
    ensure!(text.contains("-----BEGIN"), "{name} is not PEM");
    Ok(text.into_bytes())
}

fn tls() -> Result<Option<TlsOptions>> {
    let enabled = value("TEMPORAL_TLS");
    let ca = value("TEMPORAL_TLS_CA");
    let cert = value("TEMPORAL_TLS_CERT");
    let key = value("TEMPORAL_TLS_KEY");
    let domain = value("TEMPORAL_TLS_SERVER_NAME");
    ensure!(
        matches!(enabled.as_deref(), None | Some("true" | "false")),
        "TEMPORAL_TLS must be true or false"
    );
    ensure!(
        cert.is_some() == key.is_some(),
        "TEMPORAL_TLS_CERT and TEMPORAL_TLS_KEY must be set together"
    );
    let configured = ca.is_some() || cert.is_some() || domain.is_some();
    ensure!(
        !(enabled.as_deref() == Some("false") && configured),
        "TEMPORAL_TLS=false contradicts the TLS settings"
    );
    if !configured && enabled.as_deref() != Some("true") {
        return Ok(None);
    }
    let identity = match cert.zip(key) {
        Some((c, k)) => Some(
            ClientTlsOptions::builder()
                .client_cert(pem("TEMPORAL_TLS_CERT", &c)?)
                .client_private_key(pem("TEMPORAL_TLS_KEY", &k)?)
                .build(),
        ),
        None => None,
    };
    Ok(Some(
        TlsOptions::builder()
            .maybe_server_root_ca_cert(ca.map(|c| pem("TEMPORAL_TLS_CA", &c)).transpose()?)
            .maybe_client_tls_options(identity)
            .maybe_domain(domain)
            .build(),
    ))
}

pub async fn connect() -> Result<Client> {
    let tls = tls()?;
    let scheme = if tls.is_some() { "https" } else { "http" };
    let address = value("TEMPORAL_ADDRESS").unwrap_or_else(|| "127.0.0.1:7233".into());
    let connection = Connection::connect(
        ConnectionOptions::new(Url::parse(&format!("{scheme}://{address}"))?)
            .maybe_tls_options(tls)
            .build(),
    )
    .await?;
    Ok(Client::new(
        connection,
        ClientOptions::new(value("TEMPORAL_NAMESPACE").unwrap_or_else(|| "aicos".into())).build(),
    )?)
}

/// Temporal uses NOT_FOUND both for a missing workflow and for a missing namespace.
pub fn workflow_missing(status: &temporalio_client::tonic::Status) -> bool {
    use prost::Message;
    use temporalio_common::protos::google::rpc::Status;
    status.details().is_empty()
        || Status::decode(status.details()).is_ok_and(|details| {
            !details.details.iter().any(|v| {
                v.type_url.ends_with("NamespaceNotFoundFailure")
                    || v.type_url.ends_with("MultiOperationExecutionFailure")
            })
        })
}
