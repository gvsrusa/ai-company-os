//! Read-only PostgreSQL integrations. Each session connects to a policy-checked address.
mod credentials;
pub mod data;
pub mod events;
mod json_string;
pub mod mcp;
pub mod rest;
use aicos_outbound::{
    Failure as NetworkFailure,
    policy::{Class, Policy, classify},
    resolve,
};
use native_tls::TlsConnector;
use percent_encoding::percent_decode_str;
use postgres_native_tls::MakeTlsConnector;
use std::{collections::HashSet, env, time::Duration};
use tokio_postgres::{
    Client, Config, Error,
    config::{SslMode, SslNegotiation},
};
use url::Url;

#[derive(Debug)]
pub enum Failure {
    Refused(String),
    Unavailable(String),
    Network(NetworkFailure),
}

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const QUERY_TIMEOUT: Duration = Duration::from_secs(7);
const MAX_QUERY_LENGTH: usize = 2000;
const ROLE: &str = include_str!("readonly_role.sql");

pub struct Connector {
    tls: TlsConnector,
    direct: TlsConnector,
}
pub struct Rows {
    pub columns: Vec<String>,
    pub rows: Vec<String>,
    pub truncated: bool,
}

fn decode(text: &str) -> Result<String, Failure> {
    let bad_escape = || Failure::Refused("the connection string is not a postgres:// URL".into());
    let bytes = text.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'%'
            && !bytes
                .get(i + 1..i + 3)
                .is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
        {
            return Err(bad_escape());
        }
    }
    percent_decode_str(text)
        .decode_utf8()
        .map(|s| s.into_owned())
        .map_err(|_| bad_escape())
}
fn query_error(error: Error) -> Failure {
    if let Some(db) = error.as_db_error() {
        let code = db.code().code();
        return Failure::Refused(match code {
            "57014" => "the query ran longer than 5 seconds".into(),
            "25006" => "the connector is read-only; writes are refused".into(),
            _ => format!(
                "the database refused the query ({code}): {}",
                truncate(db.message(), 300)
            ),
        });
    }
    Failure::Unavailable("the database connection failed during the query".into())
}
fn truncate(value: &str, chars: usize) -> String {
    String::from_utf16_lossy(&value.encode_utf16().take(chars).collect::<Vec<_>>())
}

pub fn validate(query: &str) -> Result<&str, Failure> {
    let s = query.trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}');
    let first = s
        .split(|c: char| !c.is_ascii_alphabetic())
        .next()
        .unwrap_or_default();
    let problem = if s.is_empty() {
        Some("the query is empty")
    } else if s.encode_utf16().count() > MAX_QUERY_LENGTH {
        Some("the query is longer than 2000 characters")
    } else if s.contains(';') {
        Some("only a single statement without semicolons is allowed")
    } else if !(first.eq_ignore_ascii_case("SELECT") || first.eq_ignore_ascii_case("WITH")) {
        Some("only statements starting with SELECT or WITH are allowed")
    } else {
        None
    };
    problem.map_or(Ok(s), |p| Err(Failure::Refused(p.into())))
}

impl Connector {
    pub fn new(roots: &[String]) -> Result<Self, native_tls::Error> {
        Self::with_trust(&aicos_outbound::tls::Trust::explicit(roots)?)
    }
    pub fn with_trust(roots: &aicos_outbound::tls::Trust) -> Result<Self, native_tls::Error> {
        let mut tls = roots.builder();
        let standard = tls.build()?;
        tls.request_alpns(&["postgresql"]);
        Ok(Self {
            tls: standard,
            direct: tls.build()?,
        })
    }

    async fn client(&self, connection: &str, policy: Policy) -> Result<Client, Failure> {
        let bad_url = || Failure::Refused("the connection string is not a postgres:// URL".into());
        let url = Url::parse(connection).map_err(|_| bad_url())?;
        if !matches!(url.scheme(), "postgres" | "postgresql") {
            return Err(bad_url());
        }
        let host = url.host_str().ok_or_else(bad_url)?.trim_matches(['[', ']']);
        let port = url.port().unwrap_or(5432);
        let addresses = resolve(host, port, policy, false, None)
            .await
            .map_err(Failure::Network)?;
        let addr = addresses
            .first()
            .ok_or_else(|| Failure::Unavailable("could not resolve the database host".into()))?;
        let pinned = addr.ip().to_string();
        let loopback = classify(&pinned) == Class::Loopback;
        let tls = url
            .query_pairs()
            .find(|(k, _)| k == "sslmode")
            .map_or(!loopback, |(_, mode)| mode != "disable");
        if !tls && !loopback {
            return Err(Failure::Refused(
                "sslmode=disable is allowed only for a database on this host (loopback)".into(),
            ));
        }
        let user = decode(url.username())?;
        let user = if user.is_empty() {
            env::var("PGUSER")
                .ok()
                .filter(|s| !s.is_empty())
                .or_else(|| env::var("USER").ok())
                .unwrap_or_default()
        } else {
            user
        };
        let db = decode(url.path().strip_prefix('/').unwrap_or(url.path()))?;
        let db = if db.is_empty() {
            env::var("PGDATABASE")
                .ok()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| user.clone())
        } else {
            db
        };
        let mut config = Config::new();
        config
            .user(&user)
            .dbname(&db)
            .host(host)
            .hostaddr(addr.ip())
            .port(port)
            .application_name("aicos-readonly-connector")
            .connect_timeout(CONNECT_TIMEOUT)
            .ssl_mode(if tls {
                SslMode::Require
            } else {
                SslMode::Disable
            });
        let pass = decode(url.password().unwrap_or_default())?;
        if !pass.is_empty() {
            config.password(pass);
        } else if let Some(pass) = credentials::password(&pinned, port, &db, &user) {
            config.password(pass);
        }
        if let Ok(options) = env::var("PGOPTIONS") {
            config.options(&options);
        }
        let connector = match env::var("PGSSLNEGOTIATION").as_deref() {
            Ok("direct") if tls => {
                config.ssl_negotiation(SslNegotiation::Direct);
                &self.direct
            }
            Err(_) | Ok("" | "postgres" | "direct") => &self.tls,
            _ => {
                return Err(Failure::Unavailable(
                    "invalid PostgreSQL TLS negotiation setting".into(),
                ));
            }
        };
        let (client, connection) = tokio::time::timeout(
            CONNECT_TIMEOUT,
            config.connect(MakeTlsConnector::new(connector.clone())),
        )
        .await
        .map_err(|_| {
            Failure::Unavailable("could not connect to the database: connection timeout".into())
        })?
        .map_err(|e| {
            Failure::Unavailable(format!(
                "could not connect to the database: {}",
                e.code().map(|c| c.code()).unwrap_or("connection failed")
            ))
        })?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        Ok(client)
    }

    pub async fn query(
        &self,
        connection: &str,
        policy: Policy,
        query: &str,
        cap: u32,
        max_bytes: u32,
    ) -> Result<Rows, Failure> {
        let s = validate(query)?;
        let mut client = self.client(connection, policy).await?;
        let transaction = timed(client.build_transaction().read_only(true).start()).await?;
        timed(transaction.batch_execute("SET LOCAL statement_timeout = 5000")).await?;
        // The newline terminates a trailing SQL line comment. PostgreSQL checks the shape
        // before it returns user data. All execution stays inside the read-only transaction.
        let inner = format!("SELECT * FROM (\n{s}\n) AS aicos_query");
        let shape = timed(transaction.simple_query(&format!("{inner} LIMIT 0"))).await?;
        let columns: Vec<String> = shape
            .into_iter()
            .find_map(|m| match m {
                tokio_postgres::SimpleQueryMessage::RowDescription(cols) => {
                    Some(cols.iter().map(|c| c.name().to_owned()).collect())
                }
                _ => None,
            })
            .ok_or_else(|| {
                Failure::Unavailable("the database connection failed during the query".into())
            })?;
        if columns.iter().collect::<HashSet<_>>().len() != columns.len() {
            return Err(Failure::Refused(
                "every result column needs a distinct name (use AS)".into(),
            ));
        }
        let statement=format!("SELECT CASE WHEN sum(octet_length(j)) OVER (ROWS UNBOUNDED PRECEDING) <= $1::bigint THEN j END AS j
            FROM (SELECT row_to_json(r)::text AS j FROM ({inner} LIMIT $2::bigint) AS r) AS sized");
        let rows =
            timed(transaction.query(&statement, &[&i64::from(max_bytes), &(i64::from(cap) + 1)]))
                .await?;
        timed(transaction.rollback()).await?;
        let truncated = rows.len() > cap as usize;
        let mut out = Vec::with_capacity(rows.len().min(cap as usize));
        for row in rows {
            let json = row
                .try_get::<_, Option<String>>(0)
                .map_err(query_error)?
                .ok_or_else(|| {
                    Failure::Refused(format!(
                        "the result is larger than {max_bytes} bytes; select fewer rows or columns"
                    ))
                })?;
            if out.len() < cap as usize {
                out.push(data::preserve_numbers(&json));
            }
        }
        Ok(Rows {
            columns,
            rows: out,
            truncated,
        })
    }

    pub async fn verify(&self, connection: &str, policy: Policy) -> Result<String, Failure> {
        let client = self.client(connection, policy).await?;
        let row = timed(client.query_opt(ROLE, &[])).await?.ok_or_else(|| {
            Failure::Refused("the database did not report the connector role".into())
        })?;
        let user: &str = row.try_get("u").map_err(query_error)?;
        let database: &str = row.try_get("d").map_err(query_error)?;
        let su: bool = row.try_get("su").map_err(query_error)?;
        if su || row.try_get("bypass").map_err(query_error)? {
            return Err(Failure::Refused(format!(
                "role {user} is a {}; use a read-only role",
                if su { "superuser" } else { "BYPASSRLS role" }
            )));
        }
        let files: Vec<String> = row.try_get("files").map_err(query_error)?;
        if !files.is_empty() {
            return Err(Failure::Refused(format!(
                "role {user} is a member of {} (server file or program access); use a read-only role",
                files.join(", ")
            )));
        }
        let mut writes = vec![];
        let tables: i32 = row.try_get("tables").map_err(query_error)?;
        let schemas: i32 = row.try_get("schemas").map_err(query_error)?;
        if tables != 0 {
            writes.push(format!("write access to {tables} table(s)"));
        }
        if schemas != 0 {
            writes.push(format!("CREATE on {schemas} schema(s)"));
        }
        if row.try_get("db").map_err(query_error)? {
            writes.push("CREATE on the database".into());
        }
        if !writes.is_empty() {
            return Err(Failure::Refused(format!(
                "role {user} can write ({}); use a read-only role",
                writes.join(", ")
            )));
        }
        Ok(truncate(&format!("{user}@{database}"), 200))
    }
}

async fn timed<T>(future: impl Future<Output = Result<T, Error>>) -> Result<T, Failure> {
    tokio::time::timeout(QUERY_TIMEOUT, future)
        .await
        .map_err(|_| {
            Failure::Unavailable("the database connection failed during the query".into())
        })?
        .map_err(query_error)
}
