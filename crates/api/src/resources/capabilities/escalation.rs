use super::*;

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    escalate(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn escalate(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let key = uuid_param("requestId", key)?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
    input::check_keys(obj, &["reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let row = sqlx::query(
        "SELECT state,company_id::text FROM capability_requests WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let state: &str = row.try_get("state")?;
    if matches!(state, "verified_closed" | "cancelled") {
        return Err(Problem::ResourceConflict(
            "A closed request cannot be escalated.",
        ));
    }
    sqlx::query("UPDATE capability_requests SET escalated_at=date_trunc('milliseconds',clock_timestamp()) WHERE id=$1::text::uuid")
        .bind(&key).execute(&mut *ctx.tx).await?;
    sqlx::query("INSERT INTO capability_decisions(tenant_id,company_id,request_id,kind,actor_id,reason,from_state,to_state)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,'escalated',$4::text::uuid,$5,$6,$6)")
        .bind(&ctx.tenant).bind(row.try_get::<&str,_>("company_id")?).bind(&key).bind(&ctx.user).bind(reason).bind(state).execute(&mut *ctx.tx).await?;
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "capability_request",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "capability_request.escalated",
        "CapabilityEscalated",
        json!({"state":state,"reason":reason}),
        json!({"requestId":key}),
    )
    .await?;
    let dto = requests(&mut ctx.tx, None, Some(&key))
        .await?
        .pop()
        .ok_or(Problem::Missing)?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}
