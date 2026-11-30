use super::{App, Entity, Problem, RequestId, scope, trace::json_column, uuid_param};
use crate::resources::Tx;
use axum::{
    extract::{Extension, Path, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("requirementId", &key)?;
        let view = load(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        let etag = format!("\"{}\"", view["successor"]["version"]);
        Ok::<_, Problem>(([(header::ETAG, etag)], Entity(view)).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

async fn load(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let row = sqlx::query(concat!(
        "WITH candidates AS (", include_str!("carry_candidates.sql"),include_str!("carry_view.sql"),
        include_str!("trace_acceptance.sql"),
        ") a ON true),'[]')::text AS candidates FROM requirements s LEFT JOIN requirements p ON p.id=s.replaces_id WHERE s.id=$1::text::uuid"
    )).bind(key).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
    let successor = json_column(&row, "successor")?;
    let predecessor = json_column(&row, "predecessor")?;
    if predecessor.is_null() {
        return Ok(
            json!({"successor":successor,"predecessor":null,"candidates":[],"records":[],"followUps":[]}),
        );
    }
    Ok(
        json!({"successor":successor,"predecessor":predecessor,"candidates":json_column(&row,"candidates")?,
        "followUps":json_column(&row,"follow_ups")?,"records":json_column(&row,"records")?}),
    )
}
mod follow_up;
mod forward;
mod submit;
pub(super) use submit::{follow_up, forward};
