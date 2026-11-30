use anyhow::{Context, Result, bail, ensure};
use sqlx::postgres::{PgConnectOptions, PgSslMode};
use url::Url;

/// Preserve certificate and hostname verification when moving node-postgres
/// connection strings to SQLx. Their interpretations of "require" differ.
pub fn connect_options(connection_string: &str) -> Result<PgConnectOptions> {
    let env_mode = std::env::var("PGSSLMODE").ok();
    let negotiation = std::env::var("PGSSLNEGOTIATION").ok();
    options(
        connection_string,
        env_mode.as_deref(),
        negotiation.as_deref(),
    )
}

fn options(
    connection_string: &str,
    env_mode: Option<&str>,
    env_negotiation: Option<&str>,
) -> Result<PgConnectOptions> {
    let mut url = Url::parse(connection_string).context("invalid PostgreSQL URL")?;
    ensure!(
        matches!(url.scheme(), "postgres" | "postgresql"),
        "expected a PostgreSQL URL"
    );
    let mut mode = None;
    let mut ssl = None;
    let mut negotiation = None;
    let mut cert = false;
    let mut root_cert = false;
    let mut libpq = false;
    let pairs: Vec<_> = url.query_pairs().into_owned().collect();
    url.set_query(None);
    for (key, value) in &pairs {
        match key.as_str() {
            "sslmode" | "ssl-mode" => mode = Some(value.as_str()),
            "sslnegotiation" => negotiation = Some(value.as_str()),
            "ssl" => ssl = Some(value.as_str()),
            "uselibpqcompat" => libpq = value == "true",
            _ => {
                root_cert |= key == "sslrootcert";
                cert |= matches!(key.as_str(), "sslrootcert" | "sslcert" | "sslkey");
                url.query_pairs_mut().append_pair(key, value);
            }
        }
    }
    ensure!(
        matches!(negotiation.or(env_negotiation), None | Some("postgres")),
        "only standard PostgreSQL TLS negotiation is supported"
    );
    let mode = mode
        .or(if cert { Some("verify-full") } else { ssl })
        .or(env_mode);
    let tls = match mode {
        None | Some("disable" | "0" | "false") => PgSslMode::Disable,
        Some("no-verify") => PgSslMode::Require,
        Some("prefer") if libpq => PgSslMode::Require,
        Some("require") if libpq && !root_cert => PgSslMode::Require,
        Some("verify-ca" | "require") if libpq && root_cert => PgSslMode::VerifyCa,
        Some("verify-ca") if libpq => bail!("libpq-compatible verify-ca requires sslrootcert"),
        Some("true" | "1" | "prefer" | "require" | "verify-ca" | "verify-full") => {
            PgSslMode::VerifyFull
        }
        Some(_) => bail!("unsupported PostgreSQL TLS mode"),
    };
    Ok(url.as_str().parse::<PgConnectOptions>()?.ssl_mode(tls))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_node_tls_settings() {
        for (query, expected) in [
            ("", PgSslMode::Disable),
            ("ssl=true", PgSslMode::VerifyFull),
            ("sslmode=require", PgSslMode::VerifyFull),
            ("sslmode=verify-ca", PgSslMode::VerifyFull),
            ("sslmode=prefer", PgSslMode::VerifyFull),
            ("sslmode=no-verify", PgSslMode::Require),
            ("sslmode=disable", PgSslMode::Disable),
            ("uselibpqcompat=true&sslmode=require", PgSslMode::Require),
        ] {
            let options = options(&format!("postgres://localhost/db?{query}"), None, None).unwrap();
            assert_eq!(
                std::mem::discriminant(&options.get_ssl_mode()),
                std::mem::discriminant(&expected),
                "{query}"
            );
        }
        assert!(options("postgres://localhost/db?sslnegotiation=direct", None, None).is_err());
        assert!(options("postgres://localhost/db", None, Some("direct")).is_err());
        assert!(matches!(
            options("postgres://localhost/db", Some("require"), None)
                .unwrap()
                .get_ssl_mode(),
            PgSslMode::VerifyFull
        ));
    }
}
