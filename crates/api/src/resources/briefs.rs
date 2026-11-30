mod concept;
mod decision;
mod evidence;
mod implementation;
use super::{Tx, change::Change, input, scope, uuid_param, write};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    idempotency::PostKey,
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/design-briefs/{brief_id}/implementation-reviews",
            axum::routing::post(implementation::handler),
        )
        .route(
            "/v1/design-briefs/{brief_id}/concepts",
            axum::routing::post(concept::submit),
        )
        .route(
            "/v1/design-concepts/{concept_id}/render",
            axum::routing::post(concept::render),
        )
        .route(
            "/v1/design-briefs/{brief_id}/reviews",
            axum::routing::post(decision::handler),
        )
        .route(
            "/v1/projects/{project_id}/design-briefs",
            get(project).post(project),
        )
        .route("/v1/design-briefs/{brief_id}", get(detail))
}

fn json_value(raw: String) -> Result<Value, Problem> {
    serde_json::from_str(&raw).map_err(|_| Problem::Internal)
}

async fn one(tx: &mut Tx, key: &str, query: &'static str) -> Result<Value, Problem> {
    json_value(
        sqlx::query_scalar(query)
            .bind(key)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or(Problem::Missing)?,
    )
}

async fn list(tx: &mut Tx, key: &str, query: &'static str) -> Result<Vec<Value>, Problem> {
    let items: Vec<String> = sqlx::query_scalar(query)
        .bind(key)
        .fetch_all(&mut **tx)
        .await?;
    items.into_iter().map(json_value).collect()
}

async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let r=async{
        let mut ctx=scope(&app,&headers,None,"project.read").await?;
        let key=uuid_param("briefId",&key)?;
        let b=one(&mut ctx.tx,&key,concat!(include_str!("briefs/brief.sql")," WHERE b.id=$1::text::uuid")).await?;
        let concepts=list(&mut ctx.tx,&key,concat!(include_str!("briefs/concepts.sql")," WHERE c.brief_id=$1::text::uuid ORDER BY c.created_at")).await?;
        let reviews=list(&mut ctx.tx,&key,concat!(include_str!("briefs/reviews.sql")," WHERE r.brief_id=$1::text::uuid ORDER BY r.created_at")).await?;
        let implementation=list(&mut ctx.tx,&key,concat!(include_str!("design_systems/review.sql")," WHERE r.brief_id=$1::text::uuid ORDER BY r.created_at DESC LIMIT 100")).await?;
        let pulls=list(&mut ctx.tx,&key,
            "SELECT json_build_object('id',p.id,'number',p.number,'url',p.url,'state',p.state,'taskId',t.id,'taskTitle',t.title)::text
             FROM pull_requests p JOIN tasks t ON t.id=p.task_id WHERE t.design_brief_id=$1::text::uuid ORDER BY p.created_at DESC LIMIT 100").await?;
        ctx.tx.commit().await?;
        let tag=format!("\"{}\"",b["version"]);
        let body=json!({"brief":b,"concepts":concepts,"reviews":reviews,"implReviews":implementation,"pullRequests":pulls});
        Ok::<_,Problem>(([(header::ETAG,tag)],Entity(body)).into_response())
    }.await;
    r.unwrap_or_else(|e| e.response(&id))
}

fn entries(value: Option<&Value>, field: &str, errors: &mut Vec<Value>) -> Value {
    let Some(items) = value.and_then(Value::as_array) else {
        errors.push(issue(
            field,
            &format!(
                "Invalid input: expected array, received {}",
                type_name(value)
            ),
        ));
        return Value::Null;
    };
    let out: Vec<_> = items
        .iter()
        .enumerate()
        .map(|(i, v)| input::text(Some(v), &format!("{field}.{i}"), 1, 500, errors))
        .collect();
    if items.is_empty() {
        errors.push(issue(field, "Too small: expected array to have >=1 items"));
    }
    if items.len() > 20 {
        errors.push(issue(field, "Too big: expected array to have <=20 items"));
    }
    json!(out)
}

fn fields(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let mut data = json!({});
    for (k, max) in [("title", 300), ("problem", 5000), ("audience", 2000)] {
        data[k] = json!(input::text(obj.get(k), k, 1, max, &mut errors));
    }
    for k in ["journeys", "acceptanceCriteria"] {
        data[k] = entries(obj.get(k), k, &mut errors);
    }
    let field = "deviationThreshold";
    let threshold = match obj.get(field) {
        None => 0.15,
        Some(v) => match v.as_f64() {
            Some(n) => {
                if n < 0.0 {
                    errors.push(issue(field, "Too small: expected number to be >=0"));
                }
                if n > 1.0 {
                    errors.push(issue(field, "Too big: expected number to be <=1"));
                }
                n
            }
            None => {
                errors.push(issue(
                    field,
                    &format!(
                        "Invalid input: expected number, received {}",
                        type_name(Some(v))
                    ),
                ));
                0.0
            }
        },
    };
    data[field] = json!(threshold);
    input::check_keys(
        obj,
        &[
            "title",
            "problem",
            "audience",
            "journeys",
            "acceptanceCriteria",
            field,
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(data)
}

async fn project(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    for_project(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn for_project(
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
            "project.read"
        },
    )
    .await?;
    let key = uuid_param("projectId", key)?;
    if !creating {
        sqlx::query("SELECT 1 FROM projects WHERE id=$1::text::uuid")
            .bind(&key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        let items = list(
            &mut ctx.tx,
            &key,
            concat!(
                include_str!("briefs/brief.sql"),
                " WHERE b.project_id=$1::text::uuid ORDER BY b.created_at DESC LIMIT 200"
            ),
        )
        .await?;
        ctx.tx.commit().await?;
        return Ok(Entity(json!({"items":items})).into_response());
    }
    let body = fields(&req)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &body,
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return write::response(status, body);
    }
    let row=sqlx::query("INSERT INTO design_briefs
        (tenant_id,company_id,project_id,title,problem,audience,journeys,acceptance_criteria,design_system_version_id,deviation_threshold,created_by)
        SELECT p.tenant_id,p.company_id,p.id,$2,$3,$4,$5::text::jsonb,$6::text::jsonb,a.design_system_version_id,$7,$8::text::uuid FROM projects p
        LEFT JOIN project_design_systems a ON a.project_id=p.id WHERE p.id=$1::text::uuid
        RETURNING id::text,design_system_version_id::text")
        .bind(&key).bind(body["title"].as_str()).bind(body["problem"].as_str()).bind(body["audience"].as_str())
        .bind(body["journeys"].to_string()).bind(body["acceptanceCriteria"].to_string()).bind(body["deviationThreshold"].as_f64())
        .bind(&ctx.user).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let brief: &str = row.try_get("id")?;
    let metadata = json!({"projectId":key,"title":body["title"],"designSystemVersionId":row.try_get::<Option<&str>,_>("design_system_version_id")?,"deviationThreshold":body["deviationThreshold"]});
    let mut payload = metadata.clone();
    payload["id"] = json!(brief);
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: brief,
        kind: "design_brief",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "design_brief.created",
        "DesignBriefCreated",
        metadata,
        payload,
    )
    .await?;
    let entity = one(
        &mut ctx.tx,
        brief,
        concat!(
            include_str!("briefs/brief.sql"),
            " WHERE b.id=$1::text::uuid"
        ),
    )
    .await?;
    idem.store(&mut ctx.tx, &entity).await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::CREATED, entity)
}
