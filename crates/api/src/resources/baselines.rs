mod request;
mod selection;
use super::{profiles, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
};
use axum::{
    extract::{Extension, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
pub(crate) use request::{recover, submit};
pub(crate) use selection::preview;
pub(super) use selection::view;
use serde_json::Value;
use sqlx::Row;

pub async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let key = uuid_param("checkId", &key)?;
        let check = check(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok(Entity(check).into_response())
    }
    .await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}
async fn check(tx: &mut super::Tx, id: &str) -> Result<Value, Problem> {
    let row = sqlx::query(concat!(
        include_str!("baselines/check.sql"),
        " WHERE id=$1::text::uuid"
    ))
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    dto(&row)
}

fn dto(row: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    let mut dto: Value =
        serde_json::from_str(row.try_get("body")?).map_err(|_| Problem::Internal)?;
    dto["profile"] = profiles::snapshot(&dto["profile"], row.try_get("runner_image")?);
    Ok(dto)
}
