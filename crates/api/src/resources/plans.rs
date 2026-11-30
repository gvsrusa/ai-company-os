mod cancel;
mod confirm;
use super::*;
use axum::{
    Router,
    routing::{get, post},
};

pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/objectives/{objective_id}/plan-drafts", get(list))
        .route("/v1/plan-drafts/{draft_id}", get(get_draft))
        .route("/v1/plan-drafts/{draft_id}/cancel", post(cancel::cancel))
        .route(
            "/v1/plan-drafts/{draft_id}/objective-confirmations",
            post(confirm::confirm),
        )
}

async fn base(
    tx: &mut Tx,
    objective: Option<&str>,
    draft: Option<&str>,
) -> Result<Vec<Value>, Problem> {
    let rows: Vec<(String, Option<i64>)> = sqlx::query_as(include_str!("plans/base.sql"))
        .bind(objective)
        .bind(draft)
        .fetch_all(&mut **tx)
        .await?;
    rows.into_iter()
        .map(|(s, count)| {
            let mut dto: Value = serde_json::from_str(&s).map_err(|_| Problem::Internal)?;
            if let Some(n) = count {
                dto["taskCount"] = json!(n);
            }
            Ok(dto)
        })
        .collect()
}

async fn full(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let mut body = base(tx, None, Some(key))
        .await?
        .pop()
        .ok_or(Problem::Missing)?;
    let detail: String = sqlx::query_scalar(include_str!("plans/detail.sql"))
        .bind(key)
        .fetch_one(&mut **tx)
        .await?;
    let fields: serde_json::Map<String, Value> =
        serde_json::from_str(&detail).map_err(|_| Problem::Internal)?;
    body.as_object_mut()
        .ok_or(Problem::Internal)?
        .extend(fields);
    Ok(body)
}

async fn get_draft(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let key = uuid_param("draftId", &key)?;
        let dto = full(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(write::versioned(dto))
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let key = uuid_param("objectiveId", &key)?;
        sqlx::query("SELECT 1 FROM objectives WHERE id=$1::text::uuid")
            .bind(&key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        let items = base(&mut ctx.tx, Some(&key), None).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

const STALE: &str = "The plan draft changed since you loaded it. Reload and retry.";

async fn locked(tx: &mut Tx, key: &str) -> Result<PgRow, Problem> {
    sqlx::query("SELECT id::text,company_id::text,project_id::text,project_name,objective_id::text,objective_version,
        created_by::text,status,version,planning_run_id::text FROM plan_drafts WHERE id=$1::text::uuid FOR UPDATE")
        .bind(key).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)
}
fn check_version(d: &PgRow, expected: i64) -> Result<(), Problem> {
    let version = d.try_get::<i32, _>("version")?;
    if i64::from(version) == expected {
        Ok(())
    } else {
        Err(Problem::PreconditionFailed(STALE, Some(version)))
    }
}
