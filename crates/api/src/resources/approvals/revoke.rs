use super::*;
use axum::http::header;
use sqlx::Row;

pub(super) async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    withdraw(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn withdraw(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "approval.revoke").await?;
    let key = uuid_param("requestId", key)?;
    let expected = write::expected(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
    input::check_keys(obj, &["reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let reason = reason.ok_or(Problem::Internal)?;
    // Execution may already hold this row while it waits for a provider. Report its committed outcome.
    sqlx::query("SET LOCAL lock_timeout='30s'")
        .execute(&mut *ctx.tx)
        .await?;
    let r = sqlx::query(
        "SELECT status,version,action,target_digest,expires_at,executed_at
         FROM approval_requests WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await
    .map_err(|e| {
        if e.as_database_error().and_then(|d| d.code()).as_deref() == Some("55P03") {
            Problem::ResourceConflict(
                "An execution of this request is still in progress. Try again shortly.",
            )
        } else {
            e.into()
        }
    })?
    .ok_or(Problem::Missing)?;
    let status: &str = r.try_get("status")?;
    let version: i32 = r.try_get("version")?;
    if !matches!(status, "pending" | "approved") {
        sqlx::query(
            "INSERT INTO audit_events(tenant_id,actor_type,actor_id,action,resource_type,resource_id,correlation_id,event_metadata)
             VALUES ($1::text::uuid,'human',$2::text::uuid,'approval_request.revoke_refused','approval_request',$3::text::uuid,$4::text::uuid,$5::text::jsonb)"
        ).bind(&ctx.tenant).bind(&ctx.user).bind(&key).bind(&id.0).bind(json!({"status":status,"reason":reason}).to_string())
            .execute(&mut *ctx.tx).await?;
        ctx.tx.commit().await?;
        let stamp = r
            .try_get::<Option<chrono::DateTime<chrono::Utc>>, _>("executed_at")?
            .map(|t| {
                format!(
                    " at {}",
                    t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                )
            })
            .unwrap_or_default();
        let mut response=Problem::LifecycleConflict(format!("This request is already {status}{stamp}; only a pending or approved request can be revoked.")).response(id);
        response.headers_mut().insert(
            header::ETAG,
            format!("\"{version}\"")
                .parse()
                .map_err(|_| Problem::Internal)?,
        );
        return Ok(response);
    }
    if i64::from(version) != expected {
        return Err(Problem::PreconditionFailed(
            "If-Match does not match the current version.",
            None,
        ));
    }
    let deadline: chrono::DateTime<chrono::Utc> = r.try_get("expires_at")?;
    if deadline.timestamp_millis() <= chrono::Utc::now().timestamp_millis() {
        let at = deadline.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        sqlx::query("UPDATE approval_requests SET status='expired' WHERE id=$1::text::uuid")
            .bind(&key)
            .execute(&mut *ctx.tx)
            .await?;
        create::record(
            &mut ctx,
            id,
            &key,
            "approval_request.expired",
            "ApprovalExpired",
            json!({"expiresAt":at}),
        )
        .await?;
        ctx.tx.commit().await?;
        return Err(Problem::LifecycleConflict(format!(
            "This request expired at {at}. Raise a new one."
        )));
    }
    sqlx::query("UPDATE approval_requests SET status='revoked',revoked_by=$2::text::uuid,revoked_at=clock_timestamp(),revoke_reason=$3 WHERE id=$1::text::uuid")
        .bind(&key).bind(&ctx.user).bind(reason).execute(&mut *ctx.tx).await?;
    create::record(
        &mut ctx,
        id,
        &key,
        "approval_request.revoked",
        "ApprovalRevoked",
        json!({
            "action":r.try_get::<&str,_>("action")?,"previousStatus":status,"reason":reason,
            "targetDigest":r.try_get::<&str,_>("target_digest")?
        }),
    )
    .await?;
    let dto = load(&mut ctx, None, Some(&key), None, Some(1), false)
        .await?
        .pop()
        .ok_or(Problem::Internal)?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}
