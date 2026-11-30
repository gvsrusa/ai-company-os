use super::super::{TenantScope, scope, uuid_param};
use crate::{App, http::Problem};
use axum::http::HeaderMap;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::Value;
use sqlx::Row;

pub(in crate::resources) struct Caller {
    pub application: String,
    pub credential: String,
    pub client: String,
    pub environment: String,
}
fn uuid(claim: Option<&str>) -> Result<&str, Problem> {
    claim
        .filter(|s| uuid::Uuid::parse_str(s).is_ok_and(|id| id.to_string() == *s))
        .ok_or(Problem::Unauthorized)
}
pub(in crate::resources) async fn ingest_scope(
    app: &App,
    headers: &HeaderMap,
    action: &str,
    required: &str,
) -> Result<(TenantScope, Option<Caller>), Problem> {
    let token = headers
        .get("authorization")
        .and_then(|h| h.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .ok_or(Problem::Unauthorized)?;
    // Only dispatch on the unverified issuer. Identity, permissions and tenant come from the verified claims.
    let is_service = token
        .split('.')
        .nth(1)
        .and_then(|p| URL_SAFE_NO_PAD.decode(p).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .is_some_and(|claims| app.service_signing.is_issuer(&claims));
    if !is_service {
        return Ok((scope(app, headers, None, action).await?, None));
    }
    let claims = app.service_signing.verify(token)?;
    let aud = match &claims["aud"] {
        Value::String(s) => s.as_str(),
        Value::Array(a) if a.len() == 1 => a[0].as_str().ok_or(Problem::Unauthorized)?,
        _ => return Err(Problem::Unauthorized),
    };
    let application = uuid(aud.strip_prefix("builds:"))?;
    if claims["sub"] != format!("application:{application}") {
        return Err(Problem::Unauthorized);
    }
    let tenant = uuid(claims["tenant"].as_str())?;
    let credential = uuid(claims["cid"].as_str())?;
    let environment = claims["env"].as_str().ok_or(Problem::Unauthorized)?;
    let scopes = claims["scope"].as_str().ok_or(Problem::Unauthorized)?;
    let row=sqlx::query("SELECT tenant_id::text,application_id::text,environment,client_id FROM auth.service_credential_active($1::text::uuid)")
        .bind(credential).fetch_optional(&app.db).await?.ok_or(Problem::Unauthorized)?;
    if row.try_get::<&str, _>("tenant_id")? != tenant
        || row.try_get::<&str, _>("application_id")? != application
        || row.try_get::<&str, _>("environment")? != environment
    {
        return Err(Problem::Unauthorized);
    }
    if !scopes.split(' ').any(|s| s == required) {
        return Err(Problem::ForbiddenDetail(match required {
            "builds.write" => "This token does not carry the builds.write scope.",
            "deployments.report" => "This token does not carry the deployments.report scope.",
            _ => return Err(Problem::Internal),
        }));
    }
    let header = uuid_param(
        "X-Tenant-Id",
        headers
            .get("x-tenant-id")
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty())
            .ok_or(Problem::TenantRequired)?,
    )?;
    if header != tenant {
        return Err(Problem::Missing);
    }
    if !aicos_authz::can("service", "releases.ingest") {
        return Err(Problem::Forbidden);
    }
    let mut tx = app.db.begin().await?;
    let user: String = sqlx::query_scalar("SELECT auth.service_principal($1::text::uuid)::text")
        .bind(tenant)
        .fetch_one(&mut *tx)
        .await?;
    sqlx::query("SELECT set_config('app.user_id',$1,true),set_config('app.tenant_id',$2,true)")
        .bind(&user)
        .bind(tenant)
        .execute(&mut *tx)
        .await?;
    let caller = Caller {
        application: application.into(),
        credential: credential.into(),
        client: row.try_get("client_id")?,
        environment: environment.into(),
    };
    Ok((
        TenantScope {
            tx,
            user,
            tenant: tenant.into(),
            role: "service".into(),
        },
        Some(caller),
    ))
}
