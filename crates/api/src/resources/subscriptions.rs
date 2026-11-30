//! Subscription lifecycle, delivery history and operator-requested redelivery.
mod validation;
use super::{TenantScope, Tx, change::Change, scope, uuid_param, write};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    idempotency::PostKey,
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/event-subscriptions",
            get(list).post(create),
        )
        .route(
            "/v1/event-subscriptions/{subscription_id}/revoke",
            post(revoke),
        )
        .route(
            "/v1/event-subscriptions/{subscription_id}/deliveries",
            get(deliveries),
        )
        .route(
            "/v1/event-subscriptions/{subscription_id}/redeliveries",
            post(redeliver),
        )
}

fn iso(d: DateTime<Utc>) -> String {
    d.to_rfc3339_opts(SecondsFormat::Millis, true)
}

macro_rules! select_sub {
    () => {
        "SELECT s.id::text, s.company_id::text, s.name, s.event_types, s.target_url,
                s.secret_ref, s.status, s.version, s.created_at, s.revoked_at,
                count(*) FILTER (WHERE d.outcome = 'delivered') AS delivered,
                count(*) FILTER (WHERE d.outcome = 'failed') AS failed,
                count(*) FILTER (WHERE d.outcome = 'dead_lettered') AS dead_lettered
           FROM event_subscriptions s
           LEFT JOIN event_deliveries d ON d.subscription_id = s.id AND d.tenant_id = s.tenant_id"
    };
}

fn subscription(row: &PgRow) -> Result<Value, Problem> {
    Ok(json!({
        "id": row.try_get::<&str, _>("id")?,
        "companyId": row.try_get::<&str, _>("company_id")?,
        "name": row.try_get::<&str, _>("name")?,
        "eventTypes": row.try_get::<Vec<String>, _>("event_types")?,
        "targetUrl": row.try_get::<&str, _>("target_url")?,
        "secretRef": row.try_get::<&str, _>("secret_ref")?,
        "status": row.try_get::<&str, _>("status")?,
        "deliveries": {
            "delivered": row.try_get::<i64, _>("delivered")?,
            "failed": row.try_get::<i64, _>("failed")?,
            "deadLettered": row.try_get::<i64, _>("dead_lettered")?,
        },
        "version": row.try_get::<i32, _>("version")?,
        "createdAt": iso(row.try_get("created_at")?),
        "revokedAt": row.try_get::<Option<DateTime<Utc>>, _>("revoked_at")?.map(iso),
    }))
}

async fn get_subscription(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let row = sqlx::query(concat!(
        select_sub!(),
        " WHERE s.id=$1::text::uuid GROUP BY s.id"
    ))
    .bind(key)
    .fetch_one(&mut **tx)
    .await?;
    subscription(&row)
}
async fn audit(
    ctx: &mut TenantScope,
    request: &RequestId,
    key: &str,
    action: &str,
    event: &str,
    meta: Value,
) -> Result<(), Problem> {
    let mut payload = meta.clone();
    payload["id"] = json!(key);
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id: request,
        key,
        kind: "event_subscription",
        version: 1,
    }
    .record(&mut ctx.tx, action, event, meta, payload)
    .await
}
async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "catalog.read").await?;
        let key = uuid_param("companyId", &key)?;
        super::ensure_company(&mut ctx.tx, &key).await?;
        let rows = sqlx::query(concat!(
            select_sub!(),
            " WHERE s.company_id=$1::text::uuid GROUP BY s.id ORDER BY s.created_at"
        ))
        .bind(key)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let items = rows
            .iter()
            .map(subscription)
            .collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok(Entity(json!({"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}
async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    create_response(&app, &id, key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn create_response(
    app: &App,
    id: &RequestId,
    key: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "integration.manage").await?;
    let key = uuid_param("companyId", &key)?;
    let data = validation::creation(&req)?;
    let user = ctx.user.clone();
    let idem = PostKey::new(
        req.headers(),
        &user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return write::response(status, body);
    }
    super::ensure_company(&mut ctx.tx, &key).await?;
    let reference = data["secretRef"].as_str().ok_or(Problem::Internal)?;
    super::secrets::assert_references(
        app,
        &mut ctx.tx,
        &ctx.tenant,
        &key,
        &[("secretRef", Some(reference))],
    )
    .await?;
    let target = data["targetUrl"].as_str().ok_or(Problem::Internal)?;
    validation::target(target, app.loopback_integrations)?;
    let types: Vec<String> =
        serde_json::from_value(data["eventTypes"].clone()).map_err(|_| Problem::Internal)?;
    let sub:String=sqlx::query_scalar("INSERT INTO event_subscriptions(tenant_id,company_id,name,event_types,target_url,secret_ref,created_by)
            VALUES($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7::text::uuid) RETURNING id::text")
            .bind(&ctx.tenant).bind(&key).bind(data["name"].as_str()).bind(&types).bind(target).bind(reference).bind(&user).fetch_one(&mut *ctx.tx).await?;
    audit(
        &mut ctx,
        id,
        &sub,
        "event_subscription.created",
        "EventSubscriptionCreated",
        json!({"eventTypes":types,"targetUrl":target,"secretRef":reference}),
    )
    .await?;
    let response = get_subscription(&mut ctx.tx, &sub).await?;
    idem.store(&mut ctx.tx, &response).await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::CREATED, response)
}

async fn lock(tx: &mut Tx, key: &str) -> Result<PgRow, Problem> {
    sqlx::query("SELECT company_id::text,status,version FROM event_subscriptions WHERE id=$1::text::uuid FOR UPDATE")
        .bind(key).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)
}
async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    revoke_response(&app, &id, key, headers)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn revoke_response(
    app: &App,
    id: &RequestId,
    key: String,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, &headers, None, "integration.manage").await?;
    let key = uuid_param("subscriptionId", &key)?;
    let expected = write::expected(&headers)?;
    let row = lock(&mut ctx.tx, &key).await?;
    if i64::from(row.try_get::<i32, _>("version")?) != expected {
        return Err(Problem::PreconditionFailed(
            "If-Match does not match the current version.",
            None,
        ));
    }
    if row.try_get::<&str, _>("status")? == "revoked" {
        return Err(Problem::ResourceConflict(
            "This subscription is already revoked.",
        ));
    }
    sqlx::query("UPDATE event_subscriptions SET status='revoked',revoked_by=$2::text::uuid,revoked_at=clock_timestamp() WHERE id=$1::text::uuid")
            .bind(&key).bind(&ctx.user).execute(&mut *ctx.tx).await?;
    audit(
        &mut ctx,
        id,
        &key,
        "event_subscription.revoked",
        "EventSubscriptionRevoked",
        json!({}),
    )
    .await?;
    let response = get_subscription(&mut ctx.tx, &key).await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::OK, response)
}

async fn deliveries(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    deliveries_response(&app, key, headers)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn deliveries_response(
    app: &App,
    key: String,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, &headers, None, "catalog.read").await?;
    let key = uuid_param("subscriptionId", &key)?;
    sqlx::query("SELECT 1 FROM event_subscriptions WHERE id=$1::text::uuid")
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let rows=sqlx::query("SELECT id::text,event_id::text,event_type,round,attempt,outcome,response_status,error,duration_ms,attempted_at
           FROM event_deliveries WHERE subscription_id=$1::text::uuid ORDER BY attempted_at DESC LIMIT 100").bind(key).fetch_all(&mut *ctx.tx).await?;
    let mut items = Vec::with_capacity(rows.len());
    for r in rows {
        items.push(json!({"id":r.try_get::<&str,_>("id")?,"eventId":r.try_get::<&str,_>("event_id")?,
            "eventType":r.try_get::<&str,_>("event_type")?,"round":r.try_get::<i32,_>("round")?,"attempt":r.try_get::<i32,_>("attempt")?,
            "outcome":r.try_get::<&str,_>("outcome")?,"responseStatus":r.try_get::<Option<i32>,_>("response_status")?,
            "error":r.try_get::<Option<&str>,_>("error")?,"durationMs":r.try_get::<i32,_>("duration_ms")?,"attemptedAt":iso(r.try_get("attempted_at")?)}));
    }
    ctx.tx.commit().await?;
    Ok(Entity(json!({"items":items})).into_response())
}

async fn redeliver(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    redeliver_response(&app, &id, key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn redeliver_response(
    app: &App,
    id: &RequestId,
    key: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "integration.manage").await?;
    let key = uuid_param("subscriptionId", &key)?;
    let data = validation::redelivery(&req)?;
    let user = ctx.user.clone();
    let idem = PostKey::new(
        req.headers(),
        &user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    let sub = lock(&mut ctx.tx, &key).await?;
    if sub.try_get::<&str, _>("status")? != "active" {
        return Err(Problem::ResourceConflict(
            "A revoked subscription receives no more deliveries.",
        ));
    }
    let event = data["eventId"].as_str().ok_or(Problem::Internal)?;
    let latest=sqlx::query("SELECT round,outcome FROM event_deliveries WHERE subscription_id=$1::text::uuid AND event_id=$2::text::uuid ORDER BY round DESC,attempt DESC LIMIT 1")
          .bind(&key).bind(event).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let round: i32 = latest.try_get("round")?;
    let queued:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM event_redeliveries WHERE subscription_id=$1::text::uuid AND event_id=$2::text::uuid AND round>$3)")
          .bind(&key).bind(event).bind(round).fetch_one(&mut *ctx.tx).await?;
    if queued {
        return Err(Problem::ResourceConflict(
            "A redelivery of this event is already waiting for the relay.",
        ));
    }
    match latest.try_get::<&str, _>("outcome")? {
        "dead_lettered" => (),
        "delivered" => {
            return Err(Problem::ResourceConflict(
                "This event was delivered; there is nothing to retry.",
            ));
        }
        _ => {
            return Err(Problem::ResourceConflict(
                "This event is still being retried automatically.",
            ));
        }
    }
    if round >= 20 {
        return Err(Problem::ResourceConflict(
            "This event was already redelivered the maximum 19 times.",
        ));
    }
    let next = round + 1;
    let r=sqlx::query("INSERT INTO event_redeliveries(tenant_id,company_id,subscription_id,event_id,round,requested_by)
           VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid) RETURNING id::text,requested_at")
         .bind(&ctx.tenant).bind(sub.try_get::<&str,_>("company_id")?).bind(&key).bind(event).bind(next).bind(&user).fetch_one(&mut *ctx.tx).await?;
    audit(
        &mut ctx,
        id,
        &key,
        "event_delivery.redelivery_requested",
        "EventRedeliveryRequested",
        json!({"eventId":event,"round":next}),
    )
    .await?;
    let body = json!({"id":r.try_get::<&str,_>("id")?,"subscriptionId":key,"eventId":event,"round":next,"requestedBy":user,"requestedAt":iso(r.try_get("requested_at")?)});
    idem.store(&mut ctx.tx, &body).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}
