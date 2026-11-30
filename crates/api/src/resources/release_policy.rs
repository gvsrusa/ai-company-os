//! The staging verification requirement used by production promotion.
use super::{Tx, change::Change, input, scope, uuid_param, write};
use crate::{
    App,
    http::{Problem, RequestId},
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::HeaderMap,
    response::Response,
};
use serde_json::{Value, json};
use sqlx::Row;

async fn view(tx: &mut Tx, application: &str) -> Result<Value, Problem> {
    let row=sqlx::query(r#"SELECT coalesce(p.require_verified_staging,false) AS required,
        coalesce(p.version,0) AS version,p.updated_by::text,
        to_char(p.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated
        FROM applications a LEFT JOIN application_release_policies p ON p.tenant_id=a.tenant_id AND p.application_id=a.id
        WHERE a.id=$1::text::uuid"#)
        .bind(application).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
    Ok(
        json!({"applicationId":application,"requireVerifiedStaging":row.try_get::<bool,_>("required")?,
        "version":row.try_get::<i32,_>("version")?,"updatedBy":row.try_get::<Option<&str>,_>("updated_by")?,
        "updatedAt":row.try_get::<Option<&str>,_>("updated")?}),
    )
}

pub async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "catalog.read").await?;
        let key = uuid_param("applicationId", &key)?;
        let policy = view(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok(write::versioned(policy))
    }
    .await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}

pub async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    store(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn store(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let key = uuid_param("applicationId", key)?;
    let required = input::required_boolean(&req, "requireVerifiedStaging")?;
    let expected = write::expected_or_zero(req.headers())?;
    let current = view(&mut ctx.tx, &key).await?;
    let stale =
        || Problem::PreconditionFailed("If-Match does not match the current version.", None);
    if current["version"].as_i64() != Some(expected) {
        return Err(stale());
    }
    if expected == 0 {
        let changed=sqlx::query("INSERT INTO application_release_policies (tenant_id,company_id,application_id,require_verified_staging,updated_by)
                SELECT tenant_id,company_id,id,$2,$3::text::uuid FROM applications WHERE id=$1::text::uuid ON CONFLICT (tenant_id,application_id) DO NOTHING")
                .bind(&key).bind(required).bind(&ctx.user).execute(&mut *ctx.tx).await?;
        if changed.rows_affected() == 0 {
            return Err(Problem::PreconditionFailed(
                "The release policy was just created; reload it.",
                None,
            ));
        }
    } else {
        let changed=sqlx::query("UPDATE application_release_policies SET require_verified_staging=$2,updated_by=$3::text::uuid,updated_at=now()
                WHERE application_id=$1::text::uuid AND version::bigint=$4")
                .bind(&key).bind(required).bind(&ctx.user).bind(expected).execute(&mut *ctx.tx).await?;
        if changed.rows_affected() == 0 {
            return Err(stale());
        }
    }
    let next = view(&mut ctx.tx, &key).await?;
    let previous = &current["requireVerifiedStaging"];
    let version = next["version"]
        .as_i64()
        .and_then(|v| i32::try_from(v).ok())
        .ok_or(Problem::Internal)?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "application",
        version,
    }
    .record(
        &mut ctx.tx,
        "application.release_policy_set",
        "ApplicationReleasePolicySet",
        json!({"requireVerifiedStaging":required,"previous":previous}),
        json!({"id":key,"requireVerifiedStaging":required,"previous":previous}),
    )
    .await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(next))
}
