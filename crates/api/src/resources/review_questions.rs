mod fields;
mod write;
use super::*;
use axum::{
    Router,
    extract::Request,
    http::StatusCode,
    routing::{MethodRouter, get},
};

#[derive(Clone, Copy)]
enum Action {
    Ask,
    Answer,
    Withdraw,
    Redirect,
    Return,
    Seen,
}
fn post(action: Action) -> MethodRouter<App> {
    axum::routing::post(
        move |State(app): State<App>,
              Extension(id): Extension<RequestId>,
              Path(key): Path<String>,
              req: Request| async move {
            write::handle(&app, &id, &key, req, action)
                .await
                .unwrap_or_else(|p| p.response(&id))
        },
    )
}
pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/tasks/{task_id}/review-questions",
            get(list).merge(post(Action::Ask)),
        )
        .route(
            "/v1/review-questions/{question_id}/answer",
            post(Action::Answer),
        )
        .route(
            "/v1/review-questions/{question_id}/withdrawal",
            post(Action::Withdraw),
        )
        .route(
            "/v1/review-questions/{question_id}/redirection",
            post(Action::Redirect),
        )
        .route(
            "/v1/review-questions/{question_id}/return",
            post(Action::Return),
        )
        .route(
            "/v1/review-questions/{question_id}/answer-seen",
            post(Action::Seen),
        )
}

struct Review {
    company: String,
    transition: Option<String>,
    named: bool,
}
async fn review(ctx: &mut TenantScope, key: &str, lock: bool) -> Result<Review, Problem> {
    let sql = if lock {
        concat!(include_str!("review_questions/review.sql"), " FOR UPDATE")
    } else {
        include_str!("review_questions/review.sql")
    };
    let row = sqlx::query(sql)
        .bind(key)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let transition: Option<String> = row.try_get("transition")?;
    let named = transition.is_some()
        && row.try_get::<Option<&str>, _>("reviewer_user_id")? == Some(&ctx.user)
        && aicos_authz::can(&ctx.role, "task.review");
    Ok(Review {
        company: row.try_get("company_id")?,
        transition,
        named,
    })
}
async fn views(
    ctx: &mut TenantScope,
    key: &str,
    transition: Option<&str>,
    single: bool,
) -> Result<Vec<Value>, Problem> {
    let sql = if single {
        concat!(
            include_str!("review_questions/view.sql"),
            " WHERE q.id=$1::text::uuid"
        )
    } else {
        concat!(
            include_str!("review_questions/view.sql"),
            " WHERE q.task_id=$1::text::uuid ORDER BY q.created_at DESC,q.id DESC"
        )
    };
    let values: Vec<String> = sqlx::query_scalar(sql)
        .bind(key)
        .bind(transition)
        .fetch_all(&mut *ctx.tx)
        .await?;
    values
        .iter()
        .map(|s| serde_json::from_str(s).map_err(|_| Problem::Internal))
        .collect()
}
async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let task = uuid_param("taskId", &key)?;
        let rev = review(&mut ctx, &task, false).await?;
        let items = views(&mut ctx, &task, rev.transition.as_deref(), false).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({"reviewTransitionId":rev.transition,"mayAsk":rev.named,"items":items}))
                .into_response(),
        )
    }
    .await;
    result.unwrap_or_else(|p| p.response(&id))
}
