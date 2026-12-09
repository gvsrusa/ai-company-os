//! `POST /v1/acp-registrations/{registration_id}/revocation` (owner/admin): revokes a custom ACP
//! registration. The revocation is terminal (one per registration) and names the revision it
//! revoked; a repeated or concurrent request returns the original. It waits for any attempt or
//! repair holding the registration, and from then on no attempt, repair, resolution or launch
//! (`acp_mode_fence`) uses it. Earlier attempts and certifications stay as receipts.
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

pub(super) async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(registration): Path<String>,
    req: Request,
) -> Response {
    record(&app, &id, &registration, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn record(
    app: &App,
    id: &RequestId,
    registration: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let registration = uuid_param("registrationId", registration)?;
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
    let row = sqlx::query(
        "SELECT company_id::text AS company, revision FROM acp_registrations
          WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&registration)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let company: String = row.try_get("company")?;
    let revision: i32 = row.try_get("revision")?;
    let inserted = sqlx::query(
        "INSERT INTO acp_registration_revocations
           (tenant_id, company_id, registration_id, revision, reason, revoked_by, request_id, revoked_at)
         VALUES (auth.current_tenant_id(), $1::text::uuid, $2::text::uuid, $3, $4,
                 $5::text::uuid, $6::text::uuid, clock_timestamp())
         ON CONFLICT (tenant_id, registration_id) DO NOTHING",
    )
    .bind(&company)
    .bind(&registration)
    .bind(revision)
    .bind(reason)
    .bind(&ctx.user)
    .bind(&id.0)
    .execute(&mut *ctx.tx)
    .await?
    .rows_affected()
        == 1;
    let row = sqlx::query(
        r#"SELECT registration_id::text AS registration, revision, reason,
            revoked_by::text AS revoked_by,
            to_char(revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS revoked
           FROM acp_registration_revocations WHERE registration_id=$1::text::uuid"#,
    )
    .bind(&registration)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let body = json!({
        "registrationId": row.try_get::<&str, _>("registration")?,
        "revision": row.try_get::<i32, _>("revision")?,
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
            key: &registration,
            kind: "acp_registration",
            version: revision,
        }
        .record(
            &mut ctx.tx,
            "acp.registration.revoke",
            "AcpRegistrationRevoked",
            json!({"registrationId":registration,"revision":revision}),
            json!({"registrationId":registration,"companyId":company}),
        )
        .await?;
    }
    ctx.tx.commit().await?;
    Ok(Entity(body).into_response())
}
