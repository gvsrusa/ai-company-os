use anyhow::{Context, Result, ensure};
use sqlx::postgres::PgPoolOptions;
use std::{env, time::Duration};

#[tokio::main]
async fn main() -> Result<()> {
    let options = aicos_postgres::connect_options(
        &env::var("DATABASE_URL").context("DATABASE_URL is required")?,
    )?;
    ensure!(
        !matches!(options.get_username(), "postgres" | "aicos_owner"),
        "DATABASE_URL must use the runtime role"
    );
    let db = PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(10))
        .connect_with(options.application_name("aicos-reconcile-plans"))
        .await?;
    let pass = aicos_api::plan_drafts::pass(&db).await?;
    db.close().await;
    println!("{}", serde_json::to_string(&pass)?);
    Ok(())
}
