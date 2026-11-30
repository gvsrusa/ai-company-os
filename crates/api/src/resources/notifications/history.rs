use super::super::{Page, PageKind, Position, scope, uuid_param};
use super::{TenantScope, iso};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
};
use axum::{
    extract::{Extension, Path, RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};
use std::{collections::HashMap, sync::LazyLock};

static EXPLANATIONS: LazyLock<HashMap<String, String>> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../../packages/contracts/src/push-delivery-explanations.json"
    ))
    .expect("checked-in delivery explanations")
});
macro_rules! columns { () => { "d.id::text,d.subscription_id::text,d.kind,d.status,d.reason,d.response_status,d.attempts,d.not_before,d.created_at,d.finished_at,d.last_attempt_at" }; }
fn explanation(row: &PgRow) -> Result<Value, Problem> {
    let status: &str = row.try_get("status")?;
    let attempts: i32 = row.try_get("attempts")?;
    let response: Option<i32> = row.try_get("response_status")?;
    let retry: Option<DateTime<Utc>> = row.try_get("not_before")?;
    let state = aicos_push::delivery::state(
        status,
        row.try_get("reason")?,
        response,
        attempts,
        retry.is_some(),
    )
    .ok_or(Problem::Internal)?;
    Ok(
        json!({"id":row.try_get::<&str,_>("id")?,"state":state,"explanation":EXPLANATIONS.get(state).ok_or(Problem::Internal)?,
          "kind":row.try_get::<&str,_>("kind")?,"plannedAt":iso(row.try_get("created_at")?),"attemptedAt":row.try_get::<Option<DateTime<Utc>>,_>("last_attempt_at")?.map(iso),
          "finishedAt":row.try_get::<Option<DateTime<Utc>>,_>("finished_at")?.filter(|_|status!="pending").map(iso),
          "nextRetryAt":retry.filter(|_|state=="retry_scheduled").map(iso),"attempts":attempts,"httpStatus":response.filter(|s|(100..=599).contains(s))
        }),
    )
}

pub(super) async fn latest(ctx: &mut TenantScope) -> Result<HashMap<String, Value>, Problem> {
    let rows=sqlx::query(concat!("SELECT DISTINCT ON (d.subscription_id) ",columns!(),"
         FROM push_deliveries d
         JOIN push_subscriptions s ON s.id=d.subscription_id
         WHERE s.user_id=$1::text::uuid
         ORDER BY d.subscription_id,coalesce(d.finished_at,d.last_attempt_at,d.created_at) DESC,d.created_at DESC,d.id DESC"))
            .bind(&ctx.user)
            .fetch_all(&mut *ctx.tx).await?;
    rows.iter()
        .map(|r| Ok((r.try_get("subscription_id")?, explanation(r)?)))
        .collect()
}

pub(super) async fn page(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    page_response(&app, &key, raw.as_deref().unwrap_or_default(), &headers)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn page_response(
    app: &App,
    key: &str,
    raw: &str,
    headers: &HeaderMap,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "tenant.read").await?;
    let page = Page::parse(raw, PageKind::Standard)?;
    let key = uuid_param("subscriptionId", key)?;
    let scope = format!("push-deliveries:{}:{}:{key}", ctx.tenant, ctx.user);
    let after = page
        .cursor
        .as_ref()
        .map(|c| {
            app.cursors
                .open(&scope, c)
                .and_then(|p| serde_json::from_str::<Position>(&p).ok())
                .ok_or(Problem::Cursor)
        })
        .transpose()?;
    let exists:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM push_subscriptions WHERE id=$1::text::uuid AND user_id=$2::text::uuid)")
            .bind(&key)
            .bind(&ctx.user)
            .fetch_one(&mut *ctx.tx).await?;
    if !exists {
        return Err(Problem::Missing);
    }
    let rows = sqlx::query(concat!(
        "SELECT ",
        columns!(),
        ",d.created_at::text AS cursor_ts
         FROM push_deliveries d
         WHERE d.subscription_id=$1::text::uuid
         AND ($2::text IS NULL OR (d.created_at,d.id)<($2::text::timestamptz,$3::text::uuid))
         ORDER BY d.created_at DESC,d.id DESC
         LIMIT $4"
    ))
    .bind(&key)
    .bind(after.as_ref().map(|p| &p.ts))
    .bind(after.as_ref().map(|p| &p.id))
    .bind((page.limit + 1) as i64)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let items = rows
        .iter()
        .take(page.limit)
        .map(explanation)
        .collect::<Result<Vec<_>, _>>()?;
    let next = if rows.len() > page.limit {
        let r = &rows[page.limit - 1];
        let p = Position {
            ts: r.try_get("cursor_ts")?,
            id: r.try_get("id")?,
        };
        Some(app.cursors.seal(
            &scope,
            &serde_json::to_string(&p).map_err(|_| Problem::Internal)?,
        ))
    } else {
        None
    };
    ctx.tx.commit().await?;
    Ok(Entity(json!({"items":items,"nextCursor":next})).into_response())
}
