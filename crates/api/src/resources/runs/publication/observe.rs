use super::*;
use crate::resources::secrets;
use chrono::{DateTime, Utc};
use zeroize::Zeroizing;

pub(super) async fn token(
    app: &App,
    ctx: &mut TenantScope,
    t: &Target,
) -> Result<Zeroizing<String>, Problem> {
    let reference =
        t.credential
            .as_deref()
            .filter(|s| !s.is_empty())
            .ok_or(Problem::ResourceConflict(
                "The repository has no active connection.",
            ))?;
    secrets::credential(app, ctx, &t.company, Some(reference), "the API")
        .await?
        .ok_or(Problem::Internal)
}
pub(super) async fn read(
    app: &App,
    t: &Target,
    token: &str,
) -> Result<(DateTime<Utc>, Value), Problem> {
    let stamp: DateTime<Utc> =
        sqlx::query_scalar("SELECT date_trunc('milliseconds',clock_timestamp())")
            .fetch_one(&app.db)
            .await?;
    Ok((stamp, inspect::inspect(app, t, token).await?))
}
pub(super) async fn save(
    ctx: &mut TenantScope,
    run: &str,
    t: &Target,
    stamp: DateTime<Utc>,
    seen: &Value,
) -> Result<String, Problem> {
    let verified = (seen["outcome"] == "verified").then_some(&seen["observed"]["pullRequest"]);
    let key=sqlx::query_scalar("INSERT INTO run_publication_checks(tenant_id,company_id,run_id,authorization_seq,repository_id,branch,outcome,expected,observed,comparison,detail,pull_request_number,pull_request_url,checked_by,started_at)
       VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::uuid,$6,$7,$8::text::jsonb,$9::text::jsonb,$10::text::jsonb,$11,$12,$13,$14::text::uuid,$15) RETURNING id::text")
        .bind(&ctx.tenant).bind(&t.company).bind(run).bind(t.seq).bind(&t.repository).bind(&t.branch).bind(seen["outcome"].as_str())
        .bind(seen["expected"].to_string()).bind(seen["observed"].to_string()).bind(seen["comparison"].to_string()).bind(seen["detail"].as_str())
        .bind(verified.and_then(|v|v["number"].as_i64()).and_then(|n|i32::try_from(n).ok())).bind(verified.and_then(|v|v["url"].as_str()))
        .bind(&ctx.user).bind(stamp).fetch_one(&mut *ctx.tx).await?;
    Ok(key)
}
pub(crate) async fn check(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.start").await?;
        let run = uuid_param("runId", &run)?;
        let (_, t) = target(&mut ctx, &run).await?;
        let t = t.map_err(|e| {
            Problem::CodedConflict(
                "publication_check_unavailable",
                e["message"].as_str().unwrap_or_default().into(),
                None,
            )
        })?;
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM run_publication_checks WHERE run_id=$1::text::uuid",
        )
        .bind(&run)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if count >= 100 {
            return Err(Problem::CodedConflict(
                "publication_check_unavailable",
                "This run already has 100 publication checks.".into(),
                None,
            ));
        }
        let token = token(&app, &mut ctx, &t).await?;
        ctx.tx.commit().await?;
        let (stamp, seen) = read(&app, &t, &token).await?;
        let mut ctx = scope(&app, &headers, None, "run.start").await?;
        let key = save(&mut ctx, &run, &t, stamp, &seen).await?;
        let dto = rows(
            &mut ctx.tx,
            &key,
            concat!(include_str!("checks.sql"), " WHERE c.id=$1::text::uuid"),
        )
        .await?
        .pop()
        .ok_or(Problem::Internal)?;
        ctx.tx.commit().await?;
        Ok((axum::http::StatusCode::CREATED, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
