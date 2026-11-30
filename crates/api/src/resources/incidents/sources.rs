use super::*;
use crate::resources::{integration_input, secrets};
async fn view(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(concat!(
        include_str!("sources.sql"),
        " WHERE id=$1::text::uuid"
    ))
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    parse(&raw)
}
pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "catalog.read").await?;
        let key = uuid_param("companyId", &key)?;
        ensure_company(&mut ctx.tx, &key).await?;
        let rows: Vec<String> = sqlx::query_scalar(concat!(
            include_str!("sources.sql"),
            " WHERE company_id=$1::text::uuid ORDER BY created_at"
        ))
        .bind(key)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let items = rows
            .iter()
            .map(|s| parse(s))
            .collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    persist(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn persist(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "integration.manage").await?;
    let key = uuid_param("companyId", key)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let name = input::text(obj.get("name"), "name", 1, 200, &mut errors);
    let reference = integration_input::secret_ref("secretRef", obj.get("secretRef"), &mut errors);
    input::check_keys(obj, &["name", "secretRef"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let data = json!({"name":name,"secretRef":reference});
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
    ensure_company(&mut ctx.tx, &key).await?;
    secrets::assert_references(
        app,
        &mut ctx.tx,
        &ctx.tenant,
        &key,
        &[("secretRef", reference)],
    )
    .await?;
    let record: String = sqlx::query_scalar(
        "INSERT INTO signal_sources(tenant_id,company_id,name,secret_ref,created_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5::text::uuid) RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&key)
    .bind(name)
    .bind(reference)
    .bind(&ctx.user)
    .fetch_one(&mut *ctx.tx)
    .await?;
    audit(
        &mut ctx,
        id,
        "signal_source",
        &record,
        1,
        ("signal_source.created", "SignalSourceCreated"),
        json!({"companyId":key,"name":name,"secretRef":reference}),
    )
    .await?;
    let dto = view(&mut ctx.tx, &record).await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::CREATED, dto)
}
pub(super) async fn disable(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "integration.manage").await?;
        let key = uuid_param("sourceId", &key)?;
        let expected = write::expected(&headers)?;
        let (version, status): (i32, String) = sqlx::query_as(
            "SELECT version,status FROM signal_sources WHERE id=$1::text::uuid FOR UPDATE",
        )
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        if i64::from(version) != expected {
            return Err(STALE);
        }
        if status == "disabled" {
            return Err(Problem::ResourceConflict("Already disabled."));
        }
        let next: i32 = sqlx::query_scalar(
            "UPDATE signal_sources SET status='disabled' WHERE id=$1::text::uuid RETURNING version",
        )
        .bind(&key)
        .fetch_one(&mut *ctx.tx)
        .await?;
        audit(
            &mut ctx,
            &id,
            "signal_source",
            &key,
            next,
            ("signal_source.disabled", "SignalSourceDisabled"),
            json!({}),
        )
        .await?;
        let dto = view(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok(write::versioned(dto))
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
