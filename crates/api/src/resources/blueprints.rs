mod apply;
mod capture;
mod content;
mod install;
mod plan;
mod role_qualification;
mod selective_hire;

use super::{Tx, change::Change, ensure_company, input, scope, uuid_param};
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
use content::Content;
pub(super) use content::{BUILTIN, ROUTE};
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/apply-blueprint",
            post(apply::handler),
        )
        .route(
            "/v1/companies/{company_id}/blueprints/{blueprint_id}/versions",
            post(capture::handler),
        )
        .route("/v1/companies/{company_id}/blueprints", post(create))
        .route("/v1/blueprints", get(list))
        .route("/v1/blueprints/{blueprint_id}", get(detail))
        .route("/v1/blueprint-versions/{version_id}", get(version))
        .merge(selective_hire::router())
        .merge(role_qualification::router())
}

fn parse(raw: &str) -> Result<Value, Problem> {
    serde_json::from_str(raw).map_err(|_| Problem::Internal)
}

async fn blueprint(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let row: String = sqlx::query_scalar(concat!(
        include_str!("blueprints/blueprint.sql"),
        " WHERE b.id=$1::text::uuid"
    ))
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    parse(&row)
}

fn summary(row: PgRow, full: bool) -> Result<Value, Problem> {
    let mut v = parse(row.try_get("summary")?)?;
    let content = Content::parse(row.try_get("content")?)?;
    v["counts"] = content.counts();
    if full {
        v["content"] = json!(content);
    }
    Ok(v)
}

async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let rows: Vec<String> = sqlx::query_scalar(concat!(
            include_str!("blueprints/blueprint.sql"),
            " ORDER BY b.name LIMIT 500"
        ))
        .fetch_all(&mut *ctx.tx)
        .await?;
        let items = rows
            .iter()
            .map(|v| parse(v))
            .collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let key = uuid_param("blueprintId", &key)?;
        let mut bp = blueprint(&mut ctx.tx, &key).await?;
        let rows = sqlx::query(concat!(
            include_str!("blueprints/version.sql"),
            " WHERE v.blueprint_id=$1::text::uuid ORDER BY v.number DESC"
        ))
        .bind(&key)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let versions = rows
            .into_iter()
            .map(|r| summary(r, false))
            .collect::<Result<Vec<_>, _>>()?;
        bp["latestVersion"] = versions
            .first()
            .map(|v| v["number"].clone())
            .unwrap_or(Value::Null);
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"blueprint":bp,"versions":versions})).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

async fn version(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let key = uuid_param("versionId", &key)?;
        let row = sqlx::query(concat!(
            include_str!("blueprints/version.sql"),
            " WHERE v.id=$1::text::uuid"
        ))
        .bind(key)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        let version = summary(row, true)?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(version).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    create_blueprint(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn create_blueprint(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "blueprint.manage").await?;
    let company = uuid_param("companyId", key)?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let name = input::text(body.get("name"), "name", 1, 200, &mut errors);
    let description = if body.contains_key("description") {
        input::text(body.get("description"), "description", 0, 2000, &mut errors)
    } else {
        Some("")
    };
    input::check_keys(body, &["name", "description"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let request = json!({"name":name,"description":description});
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &request,
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    ensure_company(&mut ctx.tx, &company).await?;
    let key:String=sqlx::query_scalar("INSERT INTO blueprints (tenant_id,company_id,name,description,created_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5::text::uuid) ON CONFLICT (tenant_id,company_id,name) DO NOTHING RETURNING id::text")
        .bind(&ctx.tenant).bind(&company).bind(name).bind(description).bind(&ctx.user).fetch_optional(&mut *ctx.tx).await?
        .ok_or(Problem::ResourceConflict("A blueprint with this name already exists in the company."))?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "blueprint",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "blueprint.created",
        "BlueprintCreated",
        json!({"companyId":company,"name":name}),
        json!({"id":key,"companyId":company,"name":name}),
    )
    .await?;
    let entity = blueprint(&mut ctx.tx, &key).await?;
    idem.store(&mut ctx.tx, &entity).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(entity)).into_response())
}
