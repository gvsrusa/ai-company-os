use super::*;
use crate::tenants::issue;

fn fields(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let priority = input::bounded_integer(obj, "providerPriority", 0, 1, 4, &mut errors);
    if !obj.contains_key("providerPriority") {
        errors.push(issue(
            "providerPriority",
            "Invalid input: expected number, received undefined",
        ));
    }
    let mut date = None;
    if let Some(v) = obj.get("scheduledFor").filter(|v| !v.is_null()) {
        date = integration_input::string("scheduledFor", Some(v), &mut errors);
        if date.is_some_and(|s| !input::iso_date(s)) {
            errors.push(issue("scheduledFor", "Invalid ISO date"));
        }
    }
    let note = obj
        .get("capacityNote")
        .filter(|v| !v.is_null())
        .and_then(|v| input::text(Some(v), "capacityNote", 1, 2000, &mut errors));
    let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
    input::check_keys(
        obj,
        &["providerPriority", "scheduledFor", "capacityNote", "reason"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(json!({"providerPriority":priority,"scheduledFor":date,"capacityNote":note,"reason":reason}))
}

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    record(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn record(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "reuse.decide").await?;
    let key = uuid_param("requestId", key)?;
    let expected = write::expected(req.headers())?;
    let data = fields(&req)?;
    let row=sqlx::query("SELECT r.company_id::text,r.requested_by::text,r.state,r.version,
        EXISTS(SELECT 1 FROM capability_requests p WHERE p.id=r.consolidated_into_id AND p.state NOT IN ('cancelled','expired','rejected')) AS following
        FROM capability_requests r WHERE r.id=$1::text::uuid")
        .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let version: i32 = row.try_get("version")?;
    if i64::from(version) != expected {
        return Err(Problem::PreconditionFailed(
            "The request changed since you loaded it.",
            Some(version),
        ));
    }
    if !matches!(ctx.role.as_str(), "owner" | "admin")
        || row.try_get::<&str, _>("requested_by")? == ctx.user
    {
        return Err(Problem::ForbiddenDetail(
            "Scheduling is a provider decision made by an owner or admin who did not request it.",
        ));
    }
    if row.try_get::<bool, _>("following")? {
        return Err(Problem::ResourceConflict(
            "This request is consolidated; schedule its primary request instead.",
        ));
    }
    let state: &str = row.try_get("state")?;
    if !matches!(
        state,
        "submitted"
            | "triage"
            | "needs_clarification"
            | "accepted"
            | "provider_in_progress"
            | "provider_review"
    ) {
        return Err(Problem::LifecycleConflict(format!(
            "Only open provider work can be scheduled (this request is {}).",
            state.replace('_', " ")
        )));
    }
    let priority = data["providerPriority"].as_i64().ok_or(Problem::Internal)? as i32;
    let date = data["scheduledFor"].as_str();
    let note = data["capacityNote"].as_str();
    let updated=sqlx::query("UPDATE capability_requests SET provider_priority=$2,scheduled_for=$3::text::date,capacity_note=$4
        WHERE id=$1::text::uuid AND version=$5")
        .bind(&key).bind(priority).bind(date).bind(note).bind(version).execute(&mut *ctx.tx).await?;
    if updated.rows_affected() != 1 {
        return Err(Problem::PreconditionFailed(
            "The request changed concurrently. Reload and retry.",
            None,
        ));
    }
    sqlx::query("INSERT INTO capability_decisions(tenant_id,company_id,request_id,kind,actor_id,reason,from_state,to_state,provider_priority,scheduled_for,capacity_note)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,'scheduled',$4::text::uuid,$5,$6,$6,$7,$8::text::date,$9)")
        .bind(&ctx.tenant).bind(row.try_get::<&str,_>("company_id")?).bind(&key).bind(&ctx.user)
        .bind(data["reason"].as_str()).bind(state).bind(priority).bind(date).bind(note).execute(&mut *ctx.tx).await?;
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
        "capability_request.scheduled",
        "CapabilityScheduled",
        data.clone(),
        json!({"requestId":key,"providerPriority":priority,"scheduledFor":date}),
    )
    .await?;
    let dto = request(&mut ctx.tx, &key).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}
