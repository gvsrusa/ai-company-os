//! `POST /v1/harness-tuples/{tuple_id}/revocation` (owner/admin): revokes one certified tuple. The
//! revocation is current and terminal (one per tuple); a repeated or concurrent request returns
//! the original revocation. From then on `harness_tuple_fence` refuses every new run pinned to the
//! tuple, and the read shows it revoked. Runs already started keep their recorded tuple.
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{change, input, scope, uuid_param},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    response::{IntoResponse, Response},
};
use serde_json::json;
use sqlx::Row;

const REVOCATION: &str = r#"SELECT tuple_id::text AS tuple, reason, revoked_by::text AS revoked_by,
    to_char(revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS revoked
    FROM harness_tuple_revocations WHERE tuple_id=$1::text::uuid"#;

pub(super) async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tuple): Path<String>,
    req: Request,
) -> Response {
    record(&app, &id, &tuple, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn record(app: &App, id: &RequestId, tuple: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let tuple = uuid_param("tupleId", tuple)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    input::check_keys(obj, &["reason"], &mut errors);
    let reason = input::text(obj.get("reason"), "reason", 1, 500, &mut errors);
    if reason.is_some_and(|r| r.chars().any(char::is_control)) {
        errors.push(issue("reason", "no control characters"));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let reason = reason.unwrap_or_default();
    // The tuple, as this owner/admin may see it (RLS). Tuples are immutable; concurrent
    // revocations meet at the primary key (one wins, the others return it).
    let company: String = sqlx::query_scalar(
        "SELECT company_id::text FROM harness_certified_tuples WHERE id=$1::text::uuid",
    )
    .bind(&tuple)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let inserted = sqlx::query(
        "INSERT INTO harness_tuple_revocations (tenant_id, company_id, tuple_id, reason, revoked_by, request_id)
         VALUES (auth.current_tenant_id(), $1::text::uuid, $2::text::uuid, $3, $4::text::uuid, $5::text::uuid)
         ON CONFLICT (tenant_id, tuple_id) DO NOTHING",
    )
    .bind(&company)
    .bind(&tuple)
    .bind(reason)
    .bind(&ctx.user)
    .bind(&id.0)
    .execute(&mut *ctx.tx)
    .await?
    .rows_affected()
        == 1;
    let row = sqlx::query(REVOCATION)
        .bind(&tuple)
        .fetch_one(&mut *ctx.tx)
        .await?;
    let body = json!({
        "tupleId": row.try_get::<&str, _>("tuple")?,
        "reason": row.try_get::<&str, _>("reason")?,
        "revokedBy": row.try_get::<&str, _>("revoked_by")?,
        "revokedAt": row.try_get::<&str, _>("revoked")?,
        "outcome": if inserted { "recorded" } else { "alreadyRevoked" },
    });
    if inserted {
        change::Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: &tuple,
            kind: "harness_tuple",
            version: 1,
        }
        .record(
            &mut ctx.tx,
            "harness.tuple.revoke",
            "HarnessTupleRevoked",
            json!({"tupleId":tuple,"companyId":company}),
            json!({"tupleId":tuple,"companyId":company}),
        )
        .await?;
    }
    ctx.tx.commit().await?;
    Ok(Entity(body).into_response())
}
