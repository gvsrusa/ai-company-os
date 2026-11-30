use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use sqlx::{Connection, PgConnection, postgres::PgConnectOptions};
use std::env;

struct Migration {
    name: &'static str,
    up: &'static str,
    down: Option<&'static str>,
}

const CATALOG: &[Migration] = include!(concat!(env!("OUT_DIR"), "/catalog.rs"));
// The PostgreSQL adapter in Kysely uses this advisory-lock key. Both clients
// must serialize on the same lock throughout a rolling migration.
const MIGRATION_LOCK: i64 = 3_853_314_791_062_309_107;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Outcome {
    migration_name: &'static str,
    direction: &'static str,
    status: &'static str,
}

async fn migrate(options: PgConnectOptions, target: usize) -> Result<Vec<Outcome>> {
    let mut connection = PgConnection::connect_with(&options).await?;
    let mut tx = connection.begin().await?;
    sqlx::raw_sql("SET LOCAL lock_timeout = '1h'")
        .execute(&mut *tx)
        .await?;
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(MIGRATION_LOCK)
        .execute(&mut *tx)
        .await?;
    sqlx::raw_sql(
        "SET LOCAL lock_timeout = DEFAULT;
         CREATE TABLE IF NOT EXISTS kysely_migration (
            name varchar(255) PRIMARY KEY, timestamp varchar(255) NOT NULL);
         CREATE TABLE IF NOT EXISTS kysely_migration_lock (
            id varchar(255) PRIMARY KEY, is_locked integer NOT NULL DEFAULT 0);
         INSERT INTO kysely_migration_lock (id) VALUES ('migration_lock') ON CONFLICT DO NOTHING;",
    )
    .execute(&mut *tx)
    .await?;

    let applied: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM kysely_migration ORDER BY timestamp::timestamptz, name COLLATE \"C\"",
    )
    .fetch_all(&mut *tx)
    .await?;
    for (i, name) in applied.iter().enumerate() {
        ensure!(
            CATALOG
                .get(i)
                .is_some_and(|migration| migration.name == name),
            "corrupted migrations: unexpected migration {name} at position {i}"
        );
    }
    let mut results = Vec::new();
    if target >= applied.len() {
        for migration in &CATALOG[applied.len()..target] {
            sqlx::raw_sql(migration.up)
                .execute(&mut *tx)
                .await
                .with_context(|| format!("migration {} failed", migration.name))?;
            sqlx::query(
                "INSERT INTO kysely_migration (name, timestamp)
                 VALUES ($1, to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))",
            )
            .bind(migration.name)
            .execute(&mut *tx)
            .await?;
            results.push(Outcome {
                migration_name: migration.name,
                direction: "Up",
                status: "Success",
            });
        }
    } else {
        for migration in CATALOG[target..applied.len()].iter().rev() {
            let status = match migration.down {
                Some(down) => {
                    sqlx::raw_sql(down)
                        .execute(&mut *tx)
                        .await
                        .with_context(|| format!("migration {} failed", migration.name))?;
                    sqlx::query("DELETE FROM kysely_migration WHERE name = $1")
                        .bind(migration.name)
                        .execute(&mut *tx)
                        .await?;
                    "Success"
                }
                None => "NotExecuted",
            };
            results.push(Outcome {
                migration_name: migration.name,
                direction: "Down",
                status,
            });
        }
    }
    tx.commit().await?;
    Ok(results)
}

pub async fn run() -> Result<()> {
    let mut args = env::args().skip(1);
    let mut target = CATALOG.len();
    let mut json = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--json" => json = true,
            "--to" => {
                let name = args.next().context("--to requires a migration name")?;
                target = CATALOG
                    .iter()
                    .position(|m| m.name == name)
                    .with_context(|| format!("unknown migration: {name}"))?
                    + 1;
            }
            _ => bail!("usage: aicos-migrate [--to NAME] [--json]"),
        }
    }
    let url = env::var("DATABASE_OWNER_URL")
        .context("DATABASE_OWNER_URL is required (migration role, never the runtime role).")?;
    let options: PgConnectOptions = aicos_postgres::connect_options(&url)?;
    let results = migrate(
        options
            .application_name("aicos-migrate")
            .options([("row_security", "off")]),
        target,
    )
    .await?;
    if json {
        println!("{}", serde_json::to_string(&results)?);
    } else if results.is_empty() {
        println!("No pending migrations.");
    } else {
        for row in results {
            println!("{}: {}", row.status, row.migration_name);
        }
    }
    Ok(())
}
