use super::{Page, PageKind, Position, change::Change, input, scope, uuid_param, valid_dto_uuid};
use crate::{
    App,
    http::{Entity, Problem, RequestId, parsed_uuid},
    idempotency::PostKey,
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::{Extension, Path, RawQuery, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use sqlx::Row;

const CYCLE: &str = "This change would create a cycle in the task dependencies.";

pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/tasks/{task_id}/dependencies", post(create))
        .route(
            "/v1/tasks/{task_id}/dependencies/{depends_on_task_id}",
            axum::routing::delete(remove),
        )
        .route("/v1/tasks/{task_id}/dependency-candidates", get(candidates))
}

fn open_task(state: &str) -> Result<(), Problem> {
    if matches!(state, "accepted" | "cancelled") {
        return Err(Problem::LifecycleConflict(format!(
            "The task is {state}; it no longer waits on anything."
        )));
    }
    Ok(())
}

fn dependency(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let field = "dependsOnTaskId";
    let value = obj.get(field);
    let dest = value.and_then(Value::as_str);
    match dest {
        Some(s) if !valid_dto_uuid(s) => errors.push(issue(field, "Invalid UUID")),
        None => errors.push(issue(
            field,
            &format!(
                "Invalid input: expected string, received {}",
                type_name(value)
            ),
        )),
        _ => {}
    }
    let reason = input::text(obj.get("reason"), "reason", 1, 500, &mut errors);
    input::check_keys(obj, &[field, "reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(json!({"dependsOnTaskId":dest,"reason":reason}))
}

async fn create(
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
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let task = uuid_param("taskId", task)?;
    let data = dependency(&req)?;
    let dest = data["dependsOnTaskId"].as_str().ok_or(Problem::Internal)?;
    let reason = data["reason"].as_str().ok_or(Problem::Internal)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }

    let row = sqlx::query("SELECT t.company_id::text,t.state,d.id::text AS dest FROM tasks t
        LEFT JOIN tasks d ON d.id=$2::text::uuid AND t.company_id=d.company_id WHERE t.id=$1::text::uuid")
        .bind(&task).bind(dest).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    if row.try_get::<Option<&str>, _>("dest")? != Some(dest) {
        return Err(Problem::MissingDetail(
            "The task it depends on was not found in this company.",
        ));
    }
    if task == dest {
        return Err(Problem::ResourceConflict("A task cannot depend on itself."));
    }
    open_task(row.try_get("state")?)?;
    let cycle: bool = sqlx::query_scalar("WITH RECURSIVE reach(id) AS (
        SELECT $2::text::uuid UNION SELECT d.depends_on_task_id FROM task_dependencies d JOIN reach r ON d.task_id=r.id
      ) SELECT EXISTS(SELECT 1 FROM reach WHERE id=$1::text::uuid)")
        .bind(&task).bind(dest).fetch_one(&mut *ctx.tx).await?;
    if cycle {
        return Err(Problem::ResourceConflict(CYCLE));
    }
    let created: String = sqlx::query_scalar(
        r#"INSERT INTO task_dependencies(tenant_id,company_id,task_id,depends_on_task_id,reason)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5)
        RETURNING to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#,
    )
    .bind(&ctx.tenant)
    .bind(row.try_get::<&str, _>("company_id")?)
    .bind(&task)
    .bind(dest)
    .bind(reason)
    .fetch_one(&mut *ctx.tx)
    .await
    .map_err(|error| match error.as_database_error() {
        Some(e) if e.is_unique_violation() => {
            Problem::ResourceConflict("This dependency already exists.")
        }
        Some(e) if e.is_check_violation() => Problem::ResourceConflict(CYCLE),
        _ => error.into(),
    })?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &task,
        kind: "task",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "task.dependency_added",
        "TaskDependencyAdded",
        data.clone(),
        json!({"taskId":task,"dependsOnTaskId":dest}),
    )
    .await?;
    let body = json!({"taskId":task,"dependsOnTaskId":dest,"reason":reason,"createdAt":created});
    idem.store(&mut ctx.tx, &body).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}

async fn candidates(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    list(&app, &headers, &task, query.as_deref().unwrap_or(""))
        .await
        .map(|body| Entity(body).into_response())
        .unwrap_or_else(|e| e.response(&id))
}

async fn list(app: &App, headers: &HeaderMap, task: &str, query: &str) -> Result<Value, Problem> {
    let mut ctx = scope(app, headers, None, "task.write").await?;
    let task = uuid_param("taskId", task)?;
    let page = Page::parse(query, PageKind::DependencyCandidates)?;
    let lower = page.query.to_lowercase();
    let list_scope = format!("dependency-candidates:{}:{task}:{lower}", ctx.tenant);
    let after: Option<Position> = page
        .cursor
        .as_ref()
        .map(|token| {
            app.cursors
                .open(&list_scope, token)
                .and_then(|s| serde_json::from_str(&s).ok())
                .ok_or(Problem::Cursor)
        })
        .transpose()?;

    let row = sqlx::query(
        "SELECT project_id::text,company_id::text,state FROM tasks WHERE id=$1::text::uuid",
    )
    .bind(&task)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    open_task(row.try_get("state")?)?;
    let exact_id = parsed_uuid(&lower).map(|u| u.to_string());
    let patterns: Vec<String> = if exact_id.is_some() {
        Vec::new()
    } else {
        page.query
            .split(input::js_whitespace)
            .filter(|s| !s.is_empty())
            .take(8)
            .map(|s| {
                format!(
                    "%{}%",
                    s.replace('\\', "\\\\")
                        .replace('%', "\\%")
                        .replace('_', "\\_")
                )
            })
            .collect()
    };
    let rows = sqlx::query(r#"
        WITH RECURSIVE waiting(id) AS (
            SELECT $1::text::uuid UNION SELECT d.task_id FROM task_dependencies d JOIN waiting w ON d.depends_on_task_id=w.id
            WHERE d.tenant_id=$2::text::uuid
        )
        SELECT k.id::text,k.title,k.state,p.id::text AS project_id,p.name,k.created_at::text AS cursor_ts,
            to_char(k.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created
        FROM tasks k JOIN projects p ON p.tenant_id=k.tenant_id AND p.id=k.project_id
        WHERE k.tenant_id=$2::text::uuid AND k.company_id=$3::text::uuid
            AND k.id NOT IN (SELECT id FROM waiting)
            AND NOT EXISTS(SELECT 1 FROM task_dependencies e WHERE e.tenant_id=k.tenant_id AND e.task_id=$1::text::uuid AND e.depends_on_task_id=k.id)
            AND ($4::text IS NULL OR k.id=$4::text::uuid) AND k.title ILIKE ALL($5::text[])
            AND ($6::text IS NULL OR (k.created_at,k.id)<($6::text::timestamptz,$7::text::uuid))
        ORDER BY k.created_at DESC,k.id DESC LIMIT $8
    "#).bind(&task).bind(&ctx.tenant).bind(row.try_get::<&str,_>("company_id")?).bind(exact_id)
        .bind(patterns).bind(after.as_ref().map(|p|&p.ts)).bind(after.as_ref().map(|p|&p.id))
        .bind((page.limit+1) as i64).fetch_all(&mut *ctx.tx).await?;
    let project: &str = row.try_get("project_id")?;
    let mut items = Vec::new();
    for r in rows.iter().take(page.limit) {
        let p: &str = r.try_get("project_id")?;
        items.push(json!({"id":r.try_get::<&str,_>("id")?,"title":r.try_get::<&str,_>("title")?,
            "state":r.try_get::<&str,_>("state")?,"projectId":p,"projectName":r.try_get::<&str,_>("name")?,
            "sameProject":p==project,"createdAt":r.try_get::<&str,_>("created")?}));
    }
    let next = if rows.len() > page.limit {
        let last = &rows[page.limit - 1];
        let pos = Position {
            ts: last.try_get("cursor_ts")?,
            id: last.try_get("id")?,
        };
        Some(app.cursors.seal(
            &list_scope,
            &serde_json::to_string(&pos).map_err(|_| Problem::Internal)?,
        ))
    } else {
        None
    };
    ctx.tx.commit().await?;
    Ok(json!({"items":items,"nextCursor":next}))
}

async fn remove(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((task, on)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result=async{
        let mut ctx=scope(&app,&headers,None,"task.write").await?;
        let task=uuid_param("taskId",&task)?;
        let on=uuid_param("dependsOnTaskId",&on)?;
        let managed:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM capability_request_links l JOIN capability_requests r ON r.id=l.request_id WHERE l.blocked_task_id=$1::text::uuid AND r.provider_task_id=$2::text::uuid)")
            .bind(&task).bind(&on).fetch_one(&mut *ctx.tx).await?;
        if managed{return Err(Problem::ResourceConflict("This dependency belongs to a capability request; it is released by that request."));}
        let removed=sqlx::query("DELETE FROM task_dependencies WHERE task_id=$1::text::uuid AND depends_on_task_id=$2::text::uuid")
            .bind(&task).bind(&on).execute(&mut *ctx.tx).await?;
        if removed.rows_affected()!=1{return Err(Problem::Missing);}
        Change{tenant:&ctx.tenant,user:&ctx.user,id:&id,key:&task,kind:"task",version:1}.record(&mut ctx.tx,"task.dependency_removed","TaskDependencyRemoved",json!({"dependsOnTaskId":on}),json!({"taskId":task,"dependsOnTaskId":on})).await?;
        let mut outcomes=super::tasks::released(&app,&mut ctx,&id,&[task],&json!({"removedDependencyOn":on})).await?;
        ctx.tx.commit().await?;
        super::tasks::settle(&app,&ctx.tenant,&ctx.user,&id,&mut outcomes).await;
        Ok(StatusCode::NO_CONTENT.into_response())
    }.await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
