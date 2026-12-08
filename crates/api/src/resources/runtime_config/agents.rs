mod fields;
use super::*;
use axum::http::StatusCode;
const CYCLE: Problem =
    Problem::ResourceConflict("This change would create a cycle in the agent reporting line.");

async fn usable_pool(
    app: &App,
    tx: &mut Tx,
    company: &str,
    pool: Option<&str>,
) -> Result<(), Problem> {
    let Some(pool) = pool else { return Ok(()) };
    let status: Option<String> = sqlx::query_scalar(
        "SELECT status FROM worker_pools WHERE id=$1::text::uuid AND company_id=$2::text::uuid",
    )
    .bind(pool)
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?;
    pool_status(app.pools.enabled, status.as_deref())
}
pub(in crate::resources) fn pool_status(
    enabled: bool,
    status: Option<&str>,
) -> Result<(), Problem> {
    let error = |missing, detail, message| {
        let errors = json!([issue("workerPoolId", message)]);
        if missing {
            Problem::MissingFields(detail, errors)
        } else {
            Problem::ConflictFields(detail.into(), errors)
        }
    };
    if !enabled {
        return Err(error(
            false,
            "Private worker pools are disabled on this deployment (WORKER_POOLS_ENABLED is not true); the agent cannot use its pool.",
            "Private worker pools are disabled on this deployment.",
        ));
    }
    match status {
        Some("active") => Ok(()),
        None => Err(error(
            true,
            "The worker pool was not found in this company.",
            "This pool was not found in this company.",
        )),
        _ => Err(error(
            false,
            "The worker pool is revoked and cannot run agents.",
            "This pool was revoked. Choose another pool or the platform worker.",
        )),
    }
}

fn tools(data: &Value) -> Vec<String> {
    data["allowedTools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}
pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    insert(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn insert(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "agent.manage").await?;
    let company = uuid_param("companyId", key)?;
    let data = fields::parse(&req, true)?;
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
    ensure_company(&mut ctx.tx, &company).await?;
    usable_pool(app, &mut ctx.tx, &company, data["workerPoolId"].as_str()).await?;
    grants::available(&mut ctx.tx, &company, &tools(&data)).await?;
    let key: String = sqlx::query_scalar(include_str!("agents/create.sql"))
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&ctx.user)
        .bind(data.to_string())
        .fetch_one(&mut *ctx.tx)
        .await
        .map_err(|e| {
            if e.as_database_error()
                .is_some_and(|d| d.code().as_deref() == Some("23505"))
            {
                Problem::ResourceConflict("An agent with this slug already exists in the company.")
            } else {
                e.into()
            }
        })?;
    let dto = one(&mut ctx.tx, AGENT, &key).await?;
    // ADR-0240: a request naming a reviewed card preview must create exactly its content.
    crate::resources::assistant_proposals::record_card_import(
        &mut ctx.tx,
        req.headers(),
        &company,
        &data,
        &key,
    )
    .await?;
    let metadata = json!({"slug":dto["slug"],"allowedTools":dto["allowedTools"],"modelRoutes":dto["modelRoutes"],"workerPoolId":dto["workerPoolId"],"designRole":dto["designRole"]});
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "agent",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "agent.created",
        "AgentCreated",
        metadata,
        json!({"agentId":key,"companyId":company}),
    )
    .await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::CREATED, dto)
}
pub(super) async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    edit(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn edit(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "agent.manage").await?;
    let key = uuid_param("agentId", key)?;
    let expected = write::expected(req.headers())?;
    let mut data = fields::parse(&req, false)?;
    let (company,version,name,status,pool):(String,i32,String,String,Option<String>)=sqlx::query_as(
        "SELECT company_id::text,version,name,status,worker_pool_id::text FROM agents WHERE id=$1::text::uuid FOR UPDATE")
        .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    if i64::from(version) != expected {
        return Err(Problem::PreconditionFailed(
            "The agent changed since you loaded it. Reload and retry.",
            Some(version),
        ));
    }
    if status == "retired" {
        return Err(Problem::LifecycleConflict(format!(
            "Agent {name} is retired; a retired agent cannot be changed."
        )));
    }
    if data["reportsToAgentId"]
        .as_str()
        .is_some_and(|s| s.eq_ignore_ascii_case(&key))
    {
        return Err(CYCLE);
    }
    for (field, sql, missing) in [
        (
            "departmentId",
            "SELECT id FROM departments WHERE id=$1::text::uuid AND company_id=$2::text::uuid",
            "The department was not found in this company.",
        ),
        (
            "reportsToAgentId",
            "SELECT id FROM agents WHERE id=$1::text::uuid AND company_id=$2::text::uuid",
            "The manager agent was not found in this company.",
        ),
    ] {
        if let Some(value) = data[field].as_str() {
            sqlx::query(sql)
                .bind(value)
                .bind(&company)
                .fetch_optional(&mut *ctx.tx)
                .await?
                .ok_or(Problem::MissingDetail(missing))?;
        }
    }
    if let Some(next) = data["workerPoolId"].as_str()
        && pool.as_deref() != Some(next)
    {
        usable_pool(app, &mut ctx.tx, &company, Some(next)).await?;
    }
    grants::available(&mut ctx.tx, &company, &tools(&data)).await?;
    sqlx::query(include_str!("agents/update.sql"))
        .bind(&key)
        .bind(data.to_string())
        .execute(&mut *ctx.tx)
        .await
        .map_err(
            |e| match e.as_database_error().and_then(|d| d.code()).as_deref() {
                Some("23514") => CYCLE,
                Some("23503") => Problem::Missing,
                _ => e.into(),
            },
        )?;
    let dto = one(&mut ctx.tx, AGENT, &key).await?;
    let mut changed = Vec::new();
    for (field, column) in [
        ("name", "name"),
        ("roleTitle", "role_title"),
        ("instructions", "instructions"),
        ("instructions", "instructions_digest"),
        ("allowedTools", "allowed_tools"),
        ("modelRoutes", "model_routes"),
        ("modelRoute", "model_routes"),
        ("status", "status"),
        ("departmentId", "department_id"),
        ("reportsToAgentId", "reports_to_agent_id"),
        ("workerPoolId", "worker_pool_id"),
        ("designRole", "design_role"),
    ] {
        if data.get(field).is_some() {
            changed.push(column);
        }
    }
    data.as_object_mut()
        .ok_or(Problem::Internal)?
        .remove("instructions");
    data["changed"] = json!(changed);
    data["fromVersion"] = json!(expected);
    data["toVersion"] = dto["version"].clone();
    data["instructionsDigest"] = dto["instructionsDigest"].clone();
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "agent",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "agent.updated",
        "AgentUpdated",
        data,
        json!({"companyId":company,"agentId":key,"version":dto["version"]}),
    )
    .await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::OK, dto)
}
