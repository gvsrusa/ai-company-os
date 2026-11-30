use aicos_vault::{Binding, Keyring};
use anyhow::{Context, Result};
use sqlx::{Connection, PgConnection, Row};
use std::{env, process::ExitCode};

async fn rotate() -> Result<ExitCode> {
    let url = env::var("DATABASE_OWNER_URL")
        .ok()
        .filter(|s| !s.is_empty())
        .context("DATABASE_OWNER_URL is required (the migration role, aicos_owner).")?;
    let ring = Keyring::parse(
        &env::var("SECRET_STORE_MASTER_KEY_REF").unwrap_or_default(),
        matches!(env::var("NODE_ENV").as_deref(), Ok("development" | "test")),
        |name| env::var(name).ok(),
    )?;
    ring.check_rotation_keys()?;
    let current = ring.current();
    let mut db = PgConnection::connect_with(&aicos_postgres::connect_options(&url)?).await?;
    let mut after: Option<String> = None;
    let (mut rewrapped, mut skipped, mut failed) = (0_u64, 0_u64, 0_u64);
    loop {
        let rows = sqlx::query(
            "SELECT id::text, tenant_id::text, company_id::text, name, version, data_key_ct, key_version
             FROM auth.secret_store_rewrap_batch($1, $2::text::uuid, 200) ORDER BY id::uuid",
        ).bind(current).bind(&after).fetch_all(&mut db).await?;
        if rows.is_empty() {
            break;
        }
        for row in rows {
            let id: String = row.try_get("id")?;
            after = Some(id.clone());
            let previous: i32 = row.try_get("key_version")?;
            if previous != current - 1 {
                continue;
            }
            let binding = Binding {
                tenant: row.try_get("tenant_id")?,
                company: row.try_get("company_id")?,
                name: row.try_get("name")?,
                version: row.try_get("version")?,
            };
            let wrapped = match ring.rewrap(&binding, previous, row.try_get("data_key_ct")?) {
                Ok(wrapped) => wrapped,
                Err(error) => {
                    println!("failed: secret {id}: {error}");
                    failed += 1;
                    continue;
                }
            };
            let done: bool =
                sqlx::query_scalar("SELECT auth.secret_store_rewrap($1::text::uuid,$2,$3,$4,$5)")
                    .bind(&id)
                    .bind(binding.version)
                    .bind(previous)
                    .bind(current)
                    .bind(wrapped)
                    .fetch_one(&mut db)
                    .await?;
            if done {
                rewrapped += 1;
            } else {
                skipped += 1;
            }
        }
    }
    let remaining: i64 = sqlx::query_scalar("SELECT auth.secret_store_pending($1)::bigint")
        .bind(current)
        .fetch_one(&mut db)
        .await?;
    println!(
        "rotated to master key {current}: rewrapped {rewrapped}, skipped {skipped}, failed {failed}, remaining {remaining}"
    );
    Ok(if failed > 0 {
        ExitCode::from(2)
    } else {
        ExitCode::SUCCESS
    })
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<ExitCode> {
    rotate().await
}
