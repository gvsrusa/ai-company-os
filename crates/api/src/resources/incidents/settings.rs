use super::*;

async fn view(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let raw:String=sqlx::query_scalar(r#"SELECT json_build_object('companyId',c.id,'severityThreshold',coalesce(s.severity_threshold,'high'),
        'version',coalesce(s.version,0),'isDefault',s.id IS NULL,'updatedAt',to_char(s.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
        FROM companies c LEFT JOIN operations_settings s ON s.company_id=c.id WHERE c.id=$1::text::uuid"#)
        .bind(key).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
    parse(&raw)
}
pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let key = uuid_param("companyId", &key)?;
        let dto = view(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(write::versioned(dto))
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
pub(super) async fn write(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    update(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn update(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let key = uuid_param("companyId", key)?;
    let expected = write::expected_or_zero(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let threshold = obj.get("severityThreshold").and_then(Value::as_str);
    if !matches!(
        threshold,
        Some("critical" | "high" | "medium" | "low" | "info")
    ) {
        errors.push(issue(
            "severityThreshold",
            r#"Invalid option: expected one of "critical"|"high"|"medium"|"low"|"info""#,
        ));
    }
    input::check_keys(obj, &["severityThreshold"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    ensure_company(&mut ctx.tx, &key).await?;
    let result: Option<(String, i32)> = if expected == 0 {
        sqlx::query_as("INSERT INTO operations_settings(tenant_id,company_id,severity_threshold,updated_by) VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid)
            ON CONFLICT DO NOTHING RETURNING id::text,version")
            .bind(&ctx.tenant).bind(&key).bind(threshold).bind(&ctx.user).fetch_optional(&mut *ctx.tx).await?
    } else {
        sqlx::query_as("UPDATE operations_settings SET severity_threshold=$1,updated_by=$2::text::uuid WHERE company_id=$3::text::uuid AND version::bigint=$4 RETURNING id::text,version")
            .bind(threshold).bind(&ctx.user).bind(&key).bind(expected).fetch_optional(&mut *ctx.tx).await?
    };
    let (record, version) = result.ok_or(STALE)?;
    audit(
        &mut ctx,
        id,
        "operations_settings",
        &record,
        version,
        ("operations_settings.updated", "OperationsSettingsUpdated"),
        json!({"companyId":key,"severityThreshold":threshold}),
    )
    .await?;
    let dto = view(&mut ctx.tx, &key).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}
