mod transition;
use super::*;
use crate::resources::{integration_input, valid_dto_uuid};
use serde_json::Map;
pub(super) use transition::routes as transitions;

fn optional_uuid<'a>(
    object: &'a Map<String, Value>,
    field: &str,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    let value = object.get(field)?;
    let s = integration_input::string(field, Some(value), errors)?;
    if !valid_dto_uuid(s) {
        errors.push(issue(field, "Invalid UUID"));
    }
    Some(s)
}

fn company_reference_error(detail: &'static str, field: &str) -> Problem {
    Problem::InvalidInput(detail, json!([issue(field, "not found in this company")]))
}

async fn record(
    ctx: &mut TenantScope,
    id: &RequestId,
    key: &str,
    names: (&str, &str),
    extra: Value,
) -> Result<Value, Problem> {
    let dto = records::change_dto(&mut ctx.tx, key).await?;
    let mut metadata =
        json!({"taskId":dto["taskId"],"signalId":dto["signalId"],"risk":dto["risk"]});
    let mut payload = json!({"id":key,"status":dto["status"]});
    if let Value::Object(fields) = extra {
        for (key, value) in fields {
            metadata[&key] = value.clone();
            payload[&key] = value;
        }
    }
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key,
        kind: "change_record",
        version: dto["version"]
            .as_i64()
            .and_then(|v| i32::try_from(v).ok())
            .ok_or(Problem::Internal)?,
    }
    .record(&mut ctx.tx, names.0, names.1, metadata, payload)
    .await?;
    Ok(dto)
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    req: Request,
) -> Response {
    insert(&app, &id, &task, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn insert(app: &App, id: &RequestId, task: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "signal.write").await?;
    let task = uuid_param("taskId", task)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let summary = input::text(obj.get("summary"), "summary", 1, 2000, &mut errors);
    let rollback = input::text(
        obj.get("rollbackPlan"),
        "rollbackPlan",
        1,
        5000,
        &mut errors,
    );
    let risk = obj.get("risk").and_then(Value::as_str);
    if !matches!(risk, Some("low" | "medium" | "high")) {
        errors.push(issue(
            "risk",
            r#"Invalid option: expected one of "low"|"medium"|"high""#,
        ));
    }
    let verification = input::text(
        obj.get("verificationPlan"),
        "verificationPlan",
        1,
        5000,
        &mut errors,
    );
    let explicit = optional_uuid(obj, "signalId", &mut errors);
    input::check_keys(
        obj,
        &[
            "summary",
            "rollbackPlan",
            "risk",
            "verificationPlan",
            "signalId",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let mut data = json!({"summary":summary,"rollbackPlan":rollback,"risk":risk,"verificationPlan":verification});
    if let Some(s) = explicit {
        data["signalId"] = json!(s);
    }
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return write::response(status, body);
    }
    let (company,implicit):(String,Option<String>)=sqlx::query_as(
        "SELECT company_id::text, CASE WHEN source='incident' AND source_ref ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN source_ref END FROM tasks WHERE id=$1::text::uuid")
        .bind(&task).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let mut linked = None;
    if let Some(candidate) = explicit.or(implicit.as_deref()) {
        let row:Option<(String,Option<String>)>=sqlx::query_as("SELECT id::text,task_id::text FROM signals WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
            .bind(candidate).bind(&company).fetch_optional(&mut *ctx.tx).await?;
        match row {
            Some((id, Some(owner))) if owner == task => linked = Some(id),
            Some((_, Some(_))) if explicit.is_some() => {
                return Err(Problem::ResourceConflict(
                    "That signal is remediated by another task.",
                ));
            }
            Some((_, None)) if explicit.is_some() => {
                return Err(Problem::ResourceConflict(
                    "That signal has no remediation task yet; triage it first.",
                ));
            }
            None if explicit.is_some() => {
                return Err(company_reference_error(
                    "signalId is not a signal of this company.",
                    "signalId",
                ));
            }
            _ => {}
        }
    }
    let key:String=sqlx::query_scalar("INSERT INTO change_records(tenant_id,company_id,task_id,signal_id,summary,rollback_plan,risk,verification_plan,created_by) VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8,$9::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(&company).bind(&task).bind(linked).bind(summary).bind(rollback).bind(risk).bind(verification)
        .bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
    let dto = record(
        &mut ctx,
        id,
        &key,
        ("change_record.created", "ChangeRecordCreated"),
        json!({}),
    )
    .await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::CREATED, dto)
}
