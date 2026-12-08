//! Reading routines: the company's list (newest first) and one routine's record. Any active
//! member of the tenant who may read the company (auditors included) reads them; nothing is
//! written and nothing is started.
use super::{LIST_MAX, company, rows, scope, summary, uuid_param, view};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
};
use axum::{
    extract::{Extension, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::json;

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let company = company(&mut ctx.tx, &raw).await?;
        let items = rows(&mut ctx.tx, &company, None, LIST_MAX)
            .await?
            .iter()
            .map(summary)
            .collect::<Result<Vec<_>, Problem>>()?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"items": items})).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let routine = uuid_param("routineId", &raw)?;
        let company: String =
            sqlx::query_scalar("SELECT company_id::text FROM routines WHERE id=$1::text::uuid")
                .bind(&routine)
                .fetch_optional(&mut *ctx.tx)
                .await?
                .ok_or(Problem::Missing)?;
        let dto = view(&mut ctx.tx, &company, &routine, &ctx.user, &ctx.role).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(crate::resources::write::versioned(dto))
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}
