use super::*;
use crate::resources::Tx;

fn parse(s: &str) -> Result<Value, Problem> {
    serde_json::from_str(s).map_err(|_| Problem::Internal)
}
async fn items(tx: &mut Tx, sql: &'static str, key: &str) -> Result<Vec<Value>, Problem> {
    sqlx::query_scalar::<_, String>(sql)
        .bind(key)
        .fetch_all(&mut **tx)
        .await?
        .iter()
        .map(|s| parse(s))
        .collect()
}

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key)
        .await
        .map(|dto| Entity(dto).into_response())
        .unwrap_or_else(|p| p.response(&id))
}
async fn read(app: &App, headers: &HeaderMap, key: &str) -> Result<Value, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let key = uuid_param("projectId", key)?;
    let summary: String = sqlx::query_scalar(include_str!("dashboard/summary.sql"))
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let mut dto = parse(&summary)?;
    dto["blockers"] =
        json!(items(&mut ctx.tx, include_str!("dashboard/blockers.sql"), &key).await?);
    let requests = sqlx::query(include_str!("dashboard/requests.sql"))
        .bind(&key)
        .fetch_all(&mut *ctx.tx)
        .await?;
    dto["counts"]["openCapabilityRequests"] = json!(requests.len());
    let mut as_consumer = Vec::new();
    let mut as_provider = Vec::new();
    for row in requests {
        if row.try_get("consumer")? {
            as_consumer.push(parse(row.try_get("as_consumer")?)?);
        }
        if row.try_get("provider")? {
            as_provider.push(parse(row.try_get("as_provider")?)?);
        }
    }
    dto["capabilityRequests"] = json!({"asConsumer":as_consumer,"asProvider":as_provider});
    let mut runs = items(&mut ctx.tx, include_str!("dashboard/runs.sql"), &key).await?;
    for run in &mut runs {
        if run["usage"]["costMicros"].is_null() {
            run["usage"]["costMicros"] = json!(0);
        }
    }
    dto["recentRuns"] = json!(runs);
    let pending:Vec<String>=sqlx::query_scalar(concat!("WITH pending AS (SELECT 'task'::text AS kind,t.id,t.title,t.reviewer_user_id,t.created_by,",include_str!("review_basis.sql"),include_str!("dashboard/reviews.sql")))
        .bind(&key).bind(&ctx.user).bind(review_roles()).fetch_all(&mut *ctx.tx).await?;
    let pending = pending
        .iter()
        .map(|s| parse(s))
        .collect::<Result<Vec<_>, _>>()?;
    dto["counts"]["pendingReviews"] = json!(pending.len());
    dto["pendingReviews"] = json!(pending);
    ctx.tx.commit().await?;
    Ok(dto)
}
