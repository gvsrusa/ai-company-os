mod publish;
mod reviews;
use super::{
    Tx, change::Change, ensure_company, input, integration_input, scope, uuid_param,
    valid_dto_uuid, write,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    idempotency::PostKey,
    tenants::issue,
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/design-implementation-reviews/{review_id}",
            get(reviews::read),
        )
        .route(
            "/v1/design-implementation-reviews/{review_id}/decision",
            axum::routing::post(reviews::decide),
        )
        .route(
            "/v1/design-systems/{design_system_id}/versions",
            axum::routing::post(publish::handler),
        )
        .route(
            "/v1/companies/{company_id}/design-systems",
            get(company).post(company),
        )
        .route("/v1/design-systems/{design_system_id}", get(detail))
        .route(
            "/v1/projects/{project_id}/design-system",
            get(project).put(project),
        )
}

fn parse_json(s: String) -> Result<Value, Problem> {
    serde_json::from_str(&s).map_err(|_| Problem::Internal)
}

async fn load_system(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let s = sqlx::query_scalar(concat!(
        include_str!("design_systems/system.sql"),
        " WHERE s.id=$1::text::uuid"
    ))
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    parse_json(s)
}

async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let r = async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let key = uuid_param("designSystemId", &key)?;
        let system = load_system(&mut ctx.tx, &key).await?;
        let versions: Vec<String> = sqlx::query_scalar(concat!(
            include_str!("design_systems/versions.sql"),
            " ORDER BY string_to_array(v.semver,'.')::integer[] DESC"
        ))
        .bind(key)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let versions = versions
            .into_iter()
            .map(parse_json)
            .collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"designSystem":system,"versions":versions})).into_response())
    }
    .await;
    r.unwrap_or_else(|e| e.response(&id))
}

async fn company(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    company_systems(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn company_systems(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let creating = req.method() == Method::POST;
    let mut ctx = scope(
        app,
        req.headers(),
        None,
        if creating {
            "design.write"
        } else {
            "company.read"
        },
    )
    .await?;
    let company = uuid_param("companyId", key)?;
    if !creating {
        ensure_company(&mut ctx.tx, &company).await?;
        let rows: Vec<String> = sqlx::query_scalar(concat!(
            include_str!("design_systems/system.sql"),
            " WHERE s.company_id=$1::text::uuid ORDER BY s.name LIMIT 200"
        ))
        .bind(company)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let items = rows
            .into_iter()
            .map(parse_json)
            .collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        return Ok(Entity(json!({"items":items})).into_response());
    }
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let name = input::text(obj.get("name"), "name", 1, 200, &mut errors);
    input::check_keys(obj, &["name"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let name = name.ok_or(Problem::Internal)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &json!({"name":name}),
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    ensure_company(&mut ctx.tx, &company).await?;
    let system: String = sqlx::query_scalar(
        "INSERT INTO design_systems (tenant_id,company_id,name,created_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid) RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(name)
    .bind(&ctx.user)
    .fetch_one(&mut *ctx.tx)
    .await
    .map_err(|e| {
        if e.as_database_error()
            .is_some_and(|d| d.is_unique_violation())
        {
            Problem::ResourceConflict("This company already has a design system with that name.")
        } else {
            e.into()
        }
    })?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &system,
        kind: "design_system",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "design_system.created",
        "DesignSystemCreated",
        json!({"companyId":company,"name":name}),
        json!({"id":system,"companyId":company}),
    )
    .await?;
    let body = load_system(&mut ctx.tx, &system).await?;
    idem.store(&mut ctx.tx, &body).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}

async fn adoption(tx: &mut Tx, project: &str) -> Result<Value, Problem> {
    parse_json(
        sqlx::query_scalar(include_str!("design_systems/adoption.sql"))
            .bind(project)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or(Problem::Missing)?,
    )
}

async fn project(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    project_system(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn project_system(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let updating = req.method() == Method::PUT;
    let mut ctx = scope(
        app,
        req.headers(),
        None,
        if updating {
            "design.write"
        } else {
            "project.read"
        },
    )
    .await?;
    let project = uuid_param("projectId", key)?;
    if updating {
        let expected = write::expected_or_zero(req.headers())?;
        let obj = input::object(&req)?;
        let mut errors = Vec::new();
        let key = "designSystemVersionId";
        let target = integration_input::string(key, obj.get(key), &mut errors);
        if target.is_some_and(|s| !valid_dto_uuid(s)) {
            errors.push(issue(key, "Invalid UUID"));
        }
        input::check_keys(obj, &[key], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let company: String =
            sqlx::query_scalar("SELECT company_id::text FROM projects WHERE id=$1::text::uuid")
                .bind(&project)
                .fetch_optional(&mut *ctx.tx)
                .await?
                .ok_or(Problem::Missing)?;
        let version=sqlx::query("SELECT id::text,design_system_id::text,semver FROM design_system_versions WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
            .bind(target).bind(&company).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::MissingDetail("That design system version was not found."))?;
        let key: &str = version.try_get("id")?;
        let current = adoption(&mut ctx.tx, &project).await?;
        let rev = current["version"].as_i64().ok_or(Problem::Internal)?;
        const STALE: &str =
            "The project’s design system changed since you loaded it. Reload and retry.";
        if expected != rev {
            return Err(Problem::PreconditionFailed(STALE, Some(rev as i32)));
        }
        if rev == 0 {
            sqlx::query("INSERT INTO project_design_systems (tenant_id,company_id,project_id,design_system_version_id,adopted_by)
                VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid)")
                .bind(&ctx.tenant).bind(company).bind(&project).bind(key).bind(&ctx.user).execute(&mut *ctx.tx).await
                .map_err(|e|if e.as_database_error().is_some_and(|d|d.is_unique_violation()){Problem::PreconditionFailed(STALE,None)}else{e.into()})?;
        } else {
            let result=sqlx::query("UPDATE project_design_systems SET design_system_version_id=$1::text::uuid,adopted_by=$2::text::uuid,adopted_at=clock_timestamp()
                WHERE project_id=$3::text::uuid AND version=$4")
                .bind(key).bind(&ctx.user).bind(&project).bind(rev as i32).execute(&mut *ctx.tx).await?;
            if result.rows_affected() == 0 {
                return Err(Problem::PreconditionFailed(
                    "The adoption changed. Reload.",
                    None,
                ));
            }
        }
        Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&project,kind:"project",version:1}
            .record(&mut ctx.tx,"project.design_system_adopted","ProjectDesignSystemAdopted",
                json!({"designSystemId":version.try_get::<&str,_>("design_system_id")?,"designSystemVersionId":key,
                    "version":version.try_get::<&str,_>("semver")?,"previousVersionId":current["designSystemVersionId"]}),
                json!({"id":project,"designSystemVersionId":key})).await?;
    }
    let result = adoption(&mut ctx.tx, &project).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(result))
}

pub(super) async fn require_approver(
    ctx: &mut super::TenantScope,
    message: &'static str,
) -> Result<(), Problem> {
    if matches!(ctx.role.as_str(), "owner" | "admin") {
        return Ok(());
    }
    let director:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM member_roles WHERE user_id=$1::text::uuid AND role='creative_director')")
        .bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
    if director {
        Ok(())
    } else {
        Err(Problem::ForbiddenDetail(message))
    }
}
