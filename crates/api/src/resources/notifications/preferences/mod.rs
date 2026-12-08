//! ADR-0247 (Cowork 19d): which Cowork events reach one of the caller's own browsers, and an
//! owner-triggered test of that browser. Only the subscription's owner reads or changes them;
//! another person's device id is simply not found.
pub(in crate::resources) mod source;

use super::*;
use axum::http::header;

/// The four classes, in their wire and column names.
const CLASSES: [(&str, &str); 4] = [
    ("turnComplete", "turn_complete"),
    ("needsInput", "needs_input"),
    ("toolPermission", "tool_permission"),
    ("routineEvent", "routine_event"),
];
/// At most one device test per browser per minute.
const TEST_INTERVAL_SECONDS: i64 = 60;

struct Device {
    paused: Option<DateTime<Utc>>,
}

async fn device(ctx: &mut TenantScope, key: &str) -> Result<Device, Problem> {
    let row = sqlx::query(
        "SELECT paused_until FROM push_subscriptions WHERE id=$1::text::uuid AND user_id=$2::text::uuid",
    )
    .bind(key)
    .bind(&ctx.user)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    Ok(Device {
        paused: row
            .try_get::<Option<DateTime<Utc>>, _>("paused_until")?
            .filter(|t| *t > Utc::now()),
    })
}

async fn current(ctx: &mut TenantScope, key: &str) -> Result<Option<PgRow>, Problem> {
    Ok(sqlx::query(
        "SELECT turn_complete,needs_input,tool_permission,routine_event,revision,
                test_at,test_outcome,test_http_status
           FROM push_cowork_preferences WHERE subscription_id=$1::text::uuid AND user_id=$2::text::uuid",
    )
    .bind(key)
    .bind(&ctx.user)
    .fetch_optional(&mut *ctx.tx)
    .await?)
}

fn view(app: &App, key: &str, dev: &Device, row: Option<&PgRow>) -> Result<(i32, Value), Problem> {
    let mut v = json!({"subscriptionId": key, "senderAvailable": app.push_vapid.is_some(),
        "pausedUntil": dev.paused.map(iso)});
    for (wire, column) in CLASSES {
        v[wire] = json!(match row {
            Some(r) => r.try_get::<bool, _>(column)?,
            None => false,
        });
    }
    let revision = row
        .map(|r| r.try_get::<i32, _>("revision"))
        .transpose()?
        .unwrap_or(0);
    v["revision"] = json!(revision);
    v["lastTest"] = match row {
        Some(r) => match r.try_get::<Option<DateTime<Utc>>, _>("test_at")? {
            Some(at) => json!({"outcome": r.try_get::<&str,_>("test_outcome")?, "at": iso(at),
                "httpStatus": r.try_get::<Option<i32>,_>("test_http_status")?}),
            None => Value::Null,
        },
        None => Value::Null,
    };
    Ok((revision, v))
}

fn tagged(revision: i32, body: Value) -> Response {
    ([(header::ETAG, format!("\"{revision}\""))], Entity(body)).into_response()
}

pub(super) async fn get(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    async move {
        let mut ctx = scope(&app, &headers, None, "tenant.read").await?;
        let key = uuid_param("subscriptionId", &key)?;
        let dev = device(&mut ctx, &key).await?;
        let row = current(&mut ctx, &key).await?;
        let (revision, body) = view(&app, &key, &dev, row.as_ref())?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(tagged(revision, body))
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

fn update_body(req: &Request) -> Result<(i32, [bool; 4]), Problem> {
    let body = input::object(req)?;
    let mut errors = vec![];
    let mut keys = vec!["expectedRevision"];
    keys.extend(CLASSES.iter().map(|(wire, _)| *wire));
    input::check_keys(body, &keys, &mut errors);
    let expected = match body.get("expectedRevision") {
        None => {
            errors.push(crate::tenants::issue(
                "expectedRevision",
                "Invalid input: expected number, received undefined",
            ));
            0
        }
        Some(_) => input::bounded_integer(body, "expectedRevision", 0, 0, i32::MAX, &mut errors),
    };
    let mut values = [false; 4];
    for (i, (wire, _)) in CLASSES.iter().enumerate() {
        match body.get(*wire) {
            Some(Value::Bool(b)) => values[i] = *b,
            v => errors.push(crate::tenants::issue(
                wire,
                &format!(
                    "Invalid input: expected boolean, received {}",
                    crate::tenants::type_name(v)
                ),
            )),
        }
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok((expected, values))
}

pub(super) async fn put(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "tenant.read").await?;
        let key = uuid_param("subscriptionId", &key)?;
        let (expected, values) = update_body(&req)?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text,0))")
            .bind(format!("push:{}:{}", ctx.tenant, ctx.user))
            .execute(&mut *ctx.tx)
            .await?;
        let dev = device(&mut ctx, &key).await?;
        let row = current(&mut ctx, &key).await?;
        let (revision, view_now) = view(&app, &key, &dev, row.as_ref())?;
        let unchanged = CLASSES
            .iter()
            .zip(values)
            .all(|((wire, _), v)| view_now[*wire] == v);
        // An identical replay (or a no-op) changes nothing and needs no fresh revision.
        if unchanged {
            ctx.tx.commit().await?;
            return Ok(tagged(revision, view_now));
        }
        if expected != revision {
            return Err(Problem::PreconditionFailed(
                "This browser's Cowork notification choices changed since you loaded them. Reload to see the current choices.",
                Some(revision),
            ));
        }
        if row.is_some() {
            sqlx::query(
                "UPDATE push_cowork_preferences
                    SET turn_complete=$3,needs_input=$4,tool_permission=$5,routine_event=$6
                  WHERE subscription_id=$1::text::uuid AND user_id=$2::text::uuid",
            )
        } else {
            sqlx::query(
                "INSERT INTO push_cowork_preferences
                   (tenant_id,subscription_id,user_id,turn_complete,needs_input,tool_permission,
                    routine_event,revision)
                 VALUES (auth.current_tenant_id(),$1::text::uuid,$2::text::uuid,$3,$4,$5,$6,1)",
            )
        }
        .bind(&key)
        .bind(&ctx.user)
        .bind(values[0])
        .bind(values[1])
        .bind(values[2])
        .bind(values[3])
        .execute(&mut *ctx.tx)
        .await?;
        let row = current(&mut ctx, &key).await?;
        let (revision, body) = view(&app, &key, &dev, row.as_ref())?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(tagged(revision, body))
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// Send one generic test notification to this browser now. The slot is recorded before the
/// request leaves (as `network_uncertain`), so a crash or a concurrent click never sends twice
/// within the interval and an unanswered request stays honest about what is known.
pub(super) async fn test(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    async move {
        let mut ctx = scope(&app, req.headers(), None, "tenant.read").await?;
        let key = uuid_param("subscriptionId", &key)?;
        let mut errors = vec![];
        input::check_keys(input::object(&req)?, &[], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text,0))")
            .bind(format!("push:{}:{}", ctx.tenant, ctx.user))
            .execute(&mut *ctx.tx)
            .await?;
        let dev = device(&mut ctx, &key).await?;
        let recent: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM push_cowork_preferences WHERE subscription_id=$1::text::uuid
                AND user_id=$2::text::uuid AND test_at > clock_timestamp() - make_interval(secs => $3))",
        )
        .bind(&key)
        .bind(&ctx.user)
        .bind(TEST_INTERVAL_SECONDS as f64)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if recent {
            return Err(Problem::Throttled);
        }
        let first = if dev.paused.is_some() {
            "device_paused"
        } else if app.push_vapid.is_none() {
            "not_configured"
        } else {
            "network_uncertain"
        };
        record(&mut ctx, &key, first, None, true).await?;
        let target = sqlx::query(
            "SELECT endpoint,p256dh,auth FROM push_subscriptions WHERE id=$1::text::uuid AND user_id=$2::text::uuid",
        )
        .bind(&key)
        .bind(&ctx.user)
        .fetch_one(&mut *ctx.tx)
        .await?;
        let (tenant, user) = (ctx.tenant.clone(), ctx.user.clone());
        ctx.tx.commit().await?;
        let (outcome, status) = if first == "network_uncertain" {
            let payload = json!({"title":"AI Company OS",
                "body":"Test notification: this browser can show alerts from AI Company OS.",
                "url":format!("/t/{tenant}/notifications/{key}"),"tag":"aicos-device-test"});
            super::sender::device_test(&app, &target, payload).await?
        } else {
            (first, None)
        };
        let mut ctx = crate::resources::member_scope(&app, user, tenant, "tenant.read").await?;
        if outcome != first {
            record(&mut ctx, &key, outcome, status, false).await?;
        }
        let at: DateTime<Utc> = sqlx::query_scalar(
            "SELECT test_at FROM push_cowork_preferences WHERE subscription_id=$1::text::uuid AND user_id=$2::text::uuid",
        )
        .bind(&key)
        .bind(&ctx.user)
        .fetch_one(&mut *ctx.tx)
        .await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({"outcome": outcome, "at": iso(at), "httpStatus": status})).into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

async fn record(
    ctx: &mut TenantScope,
    key: &str,
    outcome: &str,
    status: Option<i32>,
    stamp: bool,
) -> Result<(), Problem> {
    sqlx::query(
        "INSERT INTO push_cowork_preferences (tenant_id,subscription_id,user_id,revision,test_at,test_outcome,test_http_status)
         VALUES (auth.current_tenant_id(),$1::text::uuid,$2::text::uuid,0,clock_timestamp(),$3,$4)
         ON CONFLICT (tenant_id,subscription_id) DO UPDATE
           SET test_at=CASE WHEN $5 THEN clock_timestamp() ELSE push_cowork_preferences.test_at END,
               test_outcome=EXCLUDED.test_outcome,test_http_status=EXCLUDED.test_http_status",
    )
    .bind(key)
    .bind(&ctx.user)
    .bind(outcome)
    .bind(status)
    .bind(stamp)
    .execute(&mut *ctx.tx)
    .await?;
    Ok(())
}
