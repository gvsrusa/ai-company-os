mod eligibility;
mod history;
mod holds;
pub(super) mod preferences;
pub(crate) mod sender;
mod validation;

use super::{TenantScope, input, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, patch, put},
};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/me/push-subscriptions/{subscription_id}/deliveries/{delivery_id}/action",
            get(super::work_queue::action::get),
        )
        .route("/v1/me/push-subscriptions", get(list).post(upsert))
        .route(
            "/v1/me/push-subscriptions/{subscription_id}",
            patch(mutate).delete(remove),
        )
        .route(
            "/v1/me/push-subscriptions/{subscription_id}/pause",
            put(mutate).delete(mutate),
        )
        .route(
            "/v1/me/push-subscriptions/{subscription_id}/deliveries",
            get(history::page),
        )
        .route(
            "/v1/me/push-subscriptions/{subscription_id}/cowork-preferences",
            get(preferences::get).put(preferences::put),
        )
        .route(
            "/v1/me/push-subscriptions/{subscription_id}/cowork-preferences/test",
            axum::routing::post(preferences::test),
        )
}

macro_rules! columns {
    () => {
        "id::text, tenant_id::text, label, endpoint, kinds, paused_until, created_at, updated_at"
    };
}
fn iso(d: DateTime<Utc>) -> String {
    d.to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn item(row: &PgRow) -> Result<Value, Problem> {
    let endpoint: &str = row.try_get("endpoint")?;
    let paused = row
        .try_get::<Option<DateTime<Utc>>, _>("paused_until")?
        .filter(|t| t.timestamp_millis() > Utc::now().timestamp_millis());
    Ok(json!({
        "id":row.try_get::<&str,_>("id")?,"tenantId":row.try_get::<&str,_>("tenant_id")?,
        "label":row.try_get::<Option<&str>,_>("label")?,"endpointDigest":aicos_push::endpoint_digest(endpoint),
        "kinds":row.try_get::<Vec<String>,_>("kinds")?,"pausedUntil":paused.map(iso),
        "createdAt":iso(row.try_get("created_at")?),"updatedAt":iso(row.try_get("updated_at")?),
    }))
}

async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    headers: HeaderMap,
) -> Response {
    list_response(&app, &headers)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn list_response(app: &App, headers: &HeaderMap) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "tenant.read").await?;
    let rows = sqlx::query(concat!(
        "SELECT ",
        columns!(),
        " FROM push_subscriptions WHERE user_id=$1::text::uuid ORDER BY created_at,id"
    ))
    .bind(&ctx.user)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let mut last = history::latest(&mut ctx).await?;
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        let mut sub = item(&row)?;
        sub["lastDelivery"] = last
            .remove(row.try_get::<&str, _>("id")?)
            .unwrap_or(Value::Null);
        items.push(sub);
    }
    ctx.tx.commit().await?;
    Ok(Entity(json!({"available":app.push_public_key.is_some(),"publicKey":app.push_public_key.as_deref(),"items":items})).into_response())
}

async fn upsert(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    req: Request,
) -> Response {
    upsert_response(&app, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn upsert_response(app: &App, req: Request) -> Result<Response, Problem> {
    let TenantScope {
        mut tx,
        tenant,
        user,
        ..
    } = scope(app, req.headers(), None, "tenant.read").await?;
    let sub = validation::subscription(input::object(&req)?)?;
    if app.push_public_key.is_none() {
        return Err(Problem::PushDisabled);
    }
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text,0))")
        .bind(format!("push:{tenant}:{user}"))
        .execute(&mut *tx)
        .await?;
    let updated = sqlx::query(concat!(
        "UPDATE push_subscriptions
         SET p256dh=$3,auth=$4,kinds=$5,label=CASE WHEN $6 THEN $7 ELSE label END
         WHERE user_id=$1::text::uuid AND endpoint=$2
         RETURNING ",
        columns!()
    ))
    .bind(&user)
    .bind(sub.endpoint)
    .bind(sub.point)
    .bind(sub.auth)
    .bind(&sub.kinds)
    .bind(sub.set_label)
    .bind(sub.label)
    .fetch_optional(&mut *tx)
    .await?;
    let (code, row) = match updated {
        Some(row) => (StatusCode::OK, row),
        None => {
            let count: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM push_subscriptions WHERE user_id=$1::text::uuid",
            )
            .bind(&user)
            .fetch_one(&mut *tx)
            .await?;
            if count >= 20 {
                return Err(Problem::ResourceConflict(
                    "You already have 20 browsers subscribed here; revoke one under My notification devices first.",
                ));
            }
            let row = sqlx::query(concat!(
                "INSERT INTO push_subscriptions(tenant_id,user_id,endpoint,p256dh,auth,kinds,label)
         VALUES($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7)
         ON CONFLICT(tenant_id,user_id,endpoint) DO NOTHING
         RETURNING ",
                columns!()
            ))
            .bind(&tenant)
            .bind(&user)
            .bind(sub.endpoint)
            .bind(sub.point)
            .bind(sub.auth)
            .bind(&sub.kinds)
            .bind(sub.label)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(Problem::ResourceConflict(
                "This browser was subscribed concurrently.",
            ))?;
            (StatusCode::CREATED, row)
        }
    };
    let value = item(&row)?;
    tx.commit().await?;
    Ok((code, Entity(value)).into_response())
}

async fn mutate(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    mutate_response(&app, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn mutate_response(app: &App, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "tenant.read").await?;
    let key = uuid_param("subscriptionId", key)?;
    let row = if req.method() == axum::http::Method::PATCH {
        let body = input::object(&req)?;
        let mut errors = vec![];
        let label = validation::label(body.get("label"), &mut errors);
        input::check_keys(body, &["label"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        sqlx::query(concat!(
            "UPDATE push_subscriptions
         SET label=$3
         WHERE id=$1::text::uuid AND user_id=$2::text::uuid
         RETURNING ",
            columns!()
        ))
        .bind(&key)
        .bind(&ctx.user)
        .bind(label)
        .fetch_optional(&mut *ctx.tx)
        .await?
    } else {
        let until = if req.method() == axum::http::Method::PUT {
            Some(validation::pause(input::object(&req)?)?)
        } else {
            None
        };
        sqlx::query(concat!(
            "UPDATE push_subscriptions
         SET paused_until=$3
         WHERE id=$1::text::uuid AND user_id=$2::text::uuid
         RETURNING ",
            columns!()
        ))
        .bind(&key)
        .bind(&ctx.user)
        .bind(until)
        .fetch_optional(&mut *ctx.tx)
        .await?
    }
    .ok_or(Problem::Missing)?;
    let value = item(&row)?;
    ctx.tx.commit().await?;
    Ok(Entity(value).into_response())
}

async fn remove(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    remove_response(&app, &key, &headers)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn remove_response(app: &App, key: &str, headers: &HeaderMap) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "tenant.read").await?;
    let key = uuid_param("subscriptionId", key)?;
    let result = sqlx::query(
        "DELETE FROM push_subscriptions WHERE id=$1::text::uuid AND user_id=$2::text::uuid",
    )
    .bind(key)
    .bind(ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    if result.rows_affected() == 0 {
        return Err(Problem::Missing);
    }
    ctx.tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}
