mod input;
use super::{Tx, change::Change, ensure_company, scope, uuid_param, write};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    idempotency::PostKey,
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};
use std::collections::HashMap;
const STALE: &str = "The objective changed since you loaded it. Reload and retry.";

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/objectives",
            get(list).post(create),
        )
        .route("/v1/objectives/{objective_id}", get(detail).patch(update))
}
macro_rules! projection{()=>{r#"id::text,company_id::text,title,description,owner_user_id::text,status,target_date::text,created_by::text,version,
    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created,
    to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated"#};}

fn objective(row: &PgRow) -> Result<Value, Problem> {
    Ok(
        json!({"id":row.try_get::<&str,_>("id")?,"companyId":row.try_get::<&str,_>("company_id")?,
        "title":row.try_get::<&str,_>("title")?,"description":row.try_get::<&str,_>("description")?,
        "ownerUserId":row.try_get::<&str,_>("owner_user_id")?,"status":row.try_get::<&str,_>("status")?,
        "targetDate":row.try_get::<Option<&str>,_>("target_date")?,"createdBy":row.try_get::<&str,_>("created_by")?,
        "version":row.try_get::<i32,_>("version")?,"createdAt":row.try_get::<&str,_>("created")?,"updatedAt":row.try_get::<&str,_>("updated")?}),
    )
}
async fn one(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let row = sqlx::query(concat!(
        "SELECT ",
        projection!(),
        " FROM objectives WHERE id=$1::text::uuid"
    ))
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    objective(&row)
}
async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    h: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &h, None, "company.read").await?;
        let key = uuid_param("companyId", &key)?;
        ensure_company(&mut ctx.tx, &key).await?;
        let rows = sqlx::query(concat!(
            "SELECT ",
            projection!(),
            " FROM objectives WHERE company_id=$1::text::uuid ORDER BY created_at,id LIMIT 500"
        ))
        .bind(key)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let items = rows.iter().map(objective).collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok(Entity(json!({"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}
async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    h: HeaderMap,
) -> Response {
    let result=async{
        let mut ctx=scope(&app,&h,None,"company.read").await?;
        let key=uuid_param("objectiveId",&key)?;
        let obj=one(&mut ctx.tx,&key).await?;
        let rows=sqlx::query("SELECT id::text,slug,name,status FROM projects WHERE objective_id=$1::text::uuid ORDER BY created_at LIMIT 500")
            .bind(key).fetch_all(&mut *ctx.tx).await?;
        let ids=rows.iter().map(|r|r.try_get::<String,_>("id")).collect::<Result<Vec<_>,_>>()?;
        let mut counts=HashMap::new();
        if !ids.is_empty(){
            let states=sqlx::query("SELECT project_id::text,state,count(*) AS n FROM tasks
                WHERE project_id=ANY($1::text[]::uuid[]) GROUP BY project_id,state")
                .bind(ids).fetch_all(&mut *ctx.tx).await?;
            for r in states{
                let project:String=r.try_get("project_id")?;
                counts.entry(project).or_insert_with(||json!({}))[r.try_get::<&str,_>("state")?]=json!(r.try_get::<i64,_>("n")?);
            }
        }
        let mut projects=vec![];
        for row in rows{
            let key=row.try_get::<&str,_>("id")?;
            projects.push(json!({"id":key,"slug":row.try_get::<&str,_>("slug")?,"name":row.try_get::<&str,_>("name")?,
                "status":row.try_get::<&str,_>("status")?,"taskCounts":counts.remove(key).unwrap_or_else(||json!({}))}));
        }
        ctx.tx.commit().await?;
        Ok(([(header::ETAG,format!("\"{}\"",obj["version"]))],Entity(json!({"objective":obj,"projects":projects}))).into_response())
    }.await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}
async fn create(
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
    let mut ctx = scope(app, req.headers(), None, "objective.write").await?;
    let company = uuid_param("companyId", key)?;
    let data = input::parse(&req, true)?;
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
    let person = data["ownerUserId"].as_str().unwrap_or(&ctx.user);
    super::active_member(&mut ctx.tx, person, "ownerUserId").await?;
    let row=sqlx::query(concat!("INSERT INTO objectives(tenant_id,company_id,title,description,owner_user_id,target_date,created_by)
        VALUES($1::text::uuid,$2::text::uuid,$3,$4,$5::text::uuid,$6::text::date,$7::text::uuid) RETURNING ",projection!()))
        .bind(&ctx.tenant).bind(&company).bind(data["title"].as_str()).bind(data["description"].as_str()).bind(person)
        .bind(data["targetDate"].as_str()).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
    let body = objective(&row)?;
    let key = row.try_get("id")?;
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key,kind:"objective",version:1}
        .record(&mut ctx.tx,"objective.created","ObjectiveCreated",
            json!({"companyId":company,"title":body["title"],"ownerUserId":person,"targetDate":body["targetDate"]}),
            json!({"objectiveId":key,"companyId":company})).await?;
    idem.store(&mut ctx.tx, &body).await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::CREATED, body)
}
async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    patch(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn patch(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "objective.write").await?;
    let key = uuid_param("objectiveId", key)?;
    let expected = write::expected(req.headers())?;
    let data = input::parse(&req, false)?;
    let before = one(&mut ctx.tx, &key).await?;
    let version = before["version"].as_i64().ok_or(Problem::Internal)?;
    if version != expected {
        return Err(Problem::PreconditionFailed(STALE, Some(version as i32)));
    }
    let current = before["status"].as_str().ok_or(Problem::Internal)?;
    if let Some(next) = data["status"].as_str()
        && next != current
        && !matches!(
            (current, next),
            ("proposed", "active" | "abandoned") | ("active", "achieved" | "abandoned")
        )
    {
        return Err(Problem::LifecycleConflict(format!(
            "An objective cannot move from {current} to {next}."
        )));
    }
    if let Some(person) = data["ownerUserId"].as_str() {
        super::active_member(&mut ctx.tx, person, "ownerUserId").await?;
    }
    let row = sqlx::query(concat!(
        "UPDATE objectives SET title=COALESCE($3,title),description=COALESCE($4,description),
        owner_user_id=COALESCE($5::text::uuid,owner_user_id),status=COALESCE($6,status),
        target_date=CASE WHEN $7 THEN $8::text::date ELSE target_date END
        WHERE id=$1::text::uuid AND version::bigint=$2 RETURNING ",
        projection!()
    ))
    .bind(&key)
    .bind(expected)
    .bind(data["title"].as_str())
    .bind(data["description"].as_str())
    .bind(data["ownerUserId"].as_str())
    .bind(data["status"].as_str())
    .bind(data.get("targetDate").is_some())
    .bind(data["targetDate"].as_str())
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::PreconditionFailed(STALE, None))?;
    let body = objective(&row)?;
    let mut meta = data;
    let changed = meta
        .as_object()
        .ok_or(Problem::Internal)?
        .keys()
        .map(|k| match k.as_str() {
            "ownerUserId" => "owner_user_id",
            "targetDate" => "target_date",
            s => s,
        })
        .collect::<Vec<_>>();
    meta["changed"] = json!(changed);
    meta["fromVersion"] = json!(expected);
    meta["toVersion"] = body["version"].clone();
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"objective",version:1}
        .record(&mut ctx.tx,"objective.updated","ObjectiveUpdated",meta,
            json!({"objectiveId":key,"companyId":body["companyId"],"status":body["status"],"version":body["version"]})).await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::OK, body)
}
