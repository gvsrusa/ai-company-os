//! Consumer capability requests, provider scheduling and queue impact.
mod question;
mod schedule;
use super::*;
use axum::{
    Router,
    extract::Request,
    routing::{get, post},
};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/capability-requests/{request_id}/question",
            get(question::get),
        )
        .route(
            "/v1/capability-requests/{request_id}/question/assignment",
            post(question::post),
        )
        .route("/v1/companies/{company_id}/capability-requests", get(list))
        .route("/v1/capability-requests/{request_id}", get(detail))
        .route("/v1/projects/{project_id}/capability-queue", get(queue))
        .route(
            "/v1/capability-requests/{request_id}/schedule",
            post(schedule::handler),
        )
}

async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key, View::Company)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key, View::Request)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn queue(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key, View::Queue)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

enum View {
    Company,
    Request,
    Queue,
}
async fn read(app: &App, headers: &HeaderMap, key: &str, view: View) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "catalog.read").await?;
    let res = match view {
        View::Request => {
            let key = uuid_param("requestId", key)?;
            write::versioned(request(&mut ctx.tx, &key).await?)
        }
        View::Company => {
            let company = uuid_param("companyId", key)?;
            ensure_company(&mut ctx.tx, &company).await?;
            let items = requests(&mut ctx.tx, Some(&company), None).await?;
            Entity(json!({"items":items})).into_response()
        }
        View::Queue => {
            let project = uuid_param("projectId", key)?;
            sqlx::query("SELECT 1 FROM projects WHERE id=$1::text::uuid")
                .bind(&project)
                .fetch_optional(&mut *ctx.tx)
                .await?
                .ok_or(Problem::Missing)?;
            let raw = sqlx::query_scalar(include_str!("capabilities/queue.sql"))
                .bind(&project)
                .fetch_all(&mut *ctx.tx)
                .await?;
            Entity(json!({"projectId":project,"items":decode(raw)?})).into_response()
        }
    };
    ctx.tx.commit().await?;
    Ok(res)
}
fn decode(rows: Vec<String>) -> Result<Vec<Value>, Problem> {
    rows.into_iter()
        .map(|s| serde_json::from_str(&s).map_err(|_| Problem::Internal))
        .collect()
}
async fn requests(
    tx: &mut Tx,
    company: Option<&str>,
    id: Option<&str>,
) -> Result<Vec<Value>, Problem> {
    let rows = sqlx::query_scalar(include_str!("capabilities/requests.sql"))
        .bind(company)
        .bind(id)
        .fetch_all(&mut **tx)
        .await?;
    decode(rows)
}
async fn request(tx: &mut Tx, id: &str) -> Result<Value, Problem> {
    let mut dto = requests(tx, None, Some(id))
        .await?
        .pop()
        .ok_or(Problem::Missing)?;
    let similar = sqlx::query_scalar(include_str!("capabilities/duplicates.sql"))
        .bind(id)
        .fetch_all(&mut **tx)
        .await?;
    dto["possibleDuplicates"] = json!(decode(similar)?);
    Ok(dto)
}
