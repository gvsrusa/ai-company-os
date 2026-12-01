//! ADR-0204: the deployment operator's one-shot commands that retire a runtime component (and
//! lift a retirement). They connect as the migration role (`DATABASE_OWNER_URL`); no tenant API
//! and neither the API nor the worker role can write `runtime_retirements`.
//!
//! aicos-api retire-runtime --kind <kind> --version <version> --reason <reason>
//! aicos-api unretire-runtime --kind <kind> --version <version>
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use sqlx::{Connection, PgConnection, Row};
use std::env;

const USAGE: &str = "usage: aicos-api retire-runtime --kind <kind> --version <version> --reason <reason>\n       aicos-api unretire-runtime --kind <kind> --version <version>";

struct Args {
    kind: String,
    version: String,
    reason: Option<String>,
}

fn parse(command: &str, argv: &[String]) -> Result<Args> {
    let (mut kind, mut version, mut reason) = (None, None, None);
    let mut it = argv.iter();
    while let Some(flag) = it.next() {
        let value = it
            .next()
            .with_context(|| format!("{flag} needs a value\n{USAGE}"))?;
        let slot = match flag.as_str() {
            "--kind" => &mut kind,
            "--version" => &mut version,
            "--reason" if command == "retire-runtime" => &mut reason,
            _ => bail!("unexpected argument {flag}\n{USAGE}"),
        };
        ensure!(slot.is_none(), "{flag} given twice\n{USAGE}");
        *slot = Some(value.clone());
    }
    let kind = kind.context(USAGE)?;
    ensure!(
        aicos_sandbox::runtime::KINDS.contains(&kind.as_str()),
        "--kind must be one of {}",
        aicos_sandbox::runtime::KINDS.join(", ")
    );
    let version = version.context(USAGE)?;
    ensure!(
        (1..=300).contains(&version.chars().count()) && !version.chars().any(char::is_control),
        "--version must be the exact version string (1 to 300 characters, as recorded)"
    );
    if command == "retire-runtime" {
        let r = reason.as_deref().context(USAGE)?;
        ensure!(
            (1..=1000).contains(&r.trim().chars().count()) && !r.chars().any(char::is_control),
            "--reason must be 1 to 1000 characters"
        );
    }
    Ok(Args {
        kind,
        version,
        reason,
    })
}

/// Runs the command when `command` is one of these; prints one JSON line.
pub async fn run(command: &str, argv: &[String]) -> Result<Value> {
    let args = parse(command, argv)?;
    let url = env::var("DATABASE_OWNER_URL")
        .ok()
        .filter(|s| !s.is_empty())
        .context("DATABASE_OWNER_URL is required (the migration role, aicos_owner): retirements are operator decisions")?;
    let mut db = PgConnection::connect_with(&aicos_postgres::connect_options(&url)?).await?;
    let mut tx = db.begin().await?;
    let out = if command == "retire-runtime" {
        let row = sqlx::query(
            r#"INSERT INTO runtime_retirements (kind, version, reason) VALUES ($1, $2, $3)
               ON CONFLICT (kind, version) WHERE unretired_at IS NULL DO NOTHING
               RETURNING id::text, to_char(retired_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at"#,
        )
        .bind(&args.kind)
        .bind(&args.version)
        .bind(args.reason.as_deref().map(str::trim))
        .fetch_optional(&mut *tx)
        .await?;
        let (status, row) = match row {
            Some(row) => ("retired", row),
            None => (
                "already_retired",
                sqlx::query(
                    r#"SELECT id::text, to_char(retired_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
                       FROM runtime_retirements WHERE kind=$1 AND version=$2 AND unretired_at IS NULL"#,
                )
                .bind(&args.kind)
                .bind(&args.version)
                .fetch_one(&mut *tx)
                .await?,
            ),
        };
        json!({"status":status,"id":row.try_get::<&str,_>("id")?,"kind":args.kind,"version":args.version,"retiredAt":row.try_get::<&str,_>("at")?})
    } else {
        let row = sqlx::query(
            "UPDATE runtime_retirements SET unretired_at = now(), unretired_by = current_user
             WHERE kind=$1 AND version=$2 AND unretired_at IS NULL RETURNING id::text",
        )
        .bind(&args.kind)
        .bind(&args.version)
        .fetch_optional(&mut *tx)
        .await?;
        match row {
            Some(r) => {
                json!({"status":"unretired","id":r.try_get::<&str,_>("id")?,"kind":args.kind,"version":args.version})
            }
            None => json!({"status":"not_retired","kind":args.kind,"version":args.version}),
        }
    };
    tx.commit().await?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn v(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }
    #[test]
    fn parses_only_complete_and_bounded_arguments() {
        let a = parse(
            "retire-runtime",
            &v(&[
                "--kind",
                "host_kernel",
                "--version",
                "6.1.0",
                "--reason",
                "CVE-1",
            ]),
        )
        .unwrap();
        assert_eq!(
            (a.kind.as_str(), a.version.as_str()),
            ("host_kernel", "6.1.0")
        );
        assert!(
            parse(
                "retire-runtime",
                &v(&["--kind", "host_kernel", "--version", "6.1.0"])
            )
            .is_err()
        );
        assert!(
            parse(
                "retire-runtime",
                &v(&["--kind", "nope", "--version", "1", "--reason", "x"])
            )
            .is_err()
        );
        assert!(
            parse(
                "unretire-runtime",
                &v(&["--kind", "browser", "--version", "1", "--reason", "x"])
            )
            .is_err()
        );
        assert!(
            parse(
                "unretire-runtime",
                &v(&["--kind", "browser", "--version", "1"])
            )
            .is_ok()
        );
        assert!(
            parse(
                "unretire-runtime",
                &v(&["--kind", "browser", "--kind", "browser", "--version", "1"])
            )
            .is_err()
        );
        assert!(
            parse(
                "retire-runtime",
                &v(&["--kind", "browser", "--version", "a\nb", "--reason", "x"])
            )
            .is_err()
        );
    }
}
