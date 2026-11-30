use crate::http::Entity;
use crate::{
    App,
    http::{Problem, RequestId, parsed_uuid},
};
use axum::{
    extract::{Extension, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

pub(crate) async fn actor(app: &App, headers: &HeaderMap) -> Result<(String, String), Problem> {
    let principal = app.verifier.verify(headers).await?;
    let id = sqlx::query_scalar("SELECT auth.upsert_oidc_user($1,$2,$3)::text")
        .bind(&app.verifier.issuer)
        .bind(&principal.subject)
        .bind(&principal.display_name)
        .fetch_one(&mut *app.acquire().await?)
        .await?;
    Ok((id, principal.subject))
}

pub(crate) async fn user_tx(
    app: &App,
    user: &str,
) -> Result<sqlx::Transaction<'static, sqlx::Postgres>, Problem> {
    let mut tx = sqlx::Transaction::begin(app.acquire().await?, None).await?;
    sqlx::query("SELECT set_config('app.user_id',$1,true)")
        .bind(user)
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

async fn profile(app: &App, headers: &HeaderMap) -> Result<Value, Problem> {
    let (user, subject) = actor(app, headers).await?;
    let mut tx = user_tx(app, &user).await?;
    let display: Option<String> =
        sqlx::query_scalar("SELECT display_name FROM auth.current_profile()")
            .fetch_optional(&mut *tx)
            .await?;
    let rows = sqlx::query(
        "SELECT tenant_id::text, tenant_slug, tenant_name, role, state FROM auth.my_memberships()",
    )
    .fetch_all(&mut *tx)
    .await?;
    let mut memberships = Vec::with_capacity(rows.len());
    for row in rows {
        memberships.push(json!({
            "tenantId": row.try_get::<String,_>("tenant_id")?,
            "tenantSlug": row.try_get::<String,_>("tenant_slug")?,
            "tenantName": row.try_get::<String,_>("tenant_name")?,
            "role": row.try_get::<String,_>("role")?,
            "state": row.try_get::<String,_>("state")?,
        }));
    }
    tx.commit().await?;
    Ok(json!({"id":user,"displayName":display.unwrap_or(subject),"memberships":memberships}))
}

async fn current_tenant(app: &App, headers: &HeaderMap, tenant: &str) -> Result<Value, Problem> {
    let (user, _) = actor(app, headers).await?;
    let tenant = parsed_uuid(tenant)
        .ok_or(Problem::InvalidTenant)?
        .to_string();
    let mut tx = user_tx(app, &user).await?;
    let role: Option<String> = sqlx::query_scalar("SELECT auth.membership_role($1::text::uuid)")
        .bind(&tenant)
        .fetch_one(&mut *tx)
        .await?;
    let role = role
        .filter(|r| aicos_authz::can(r, "tenant.read"))
        .ok_or(Problem::Missing)?;
    let result = tenant_record(&mut tx, &tenant, &role).await?;
    tx.commit().await?;
    Ok(result)
}

pub(crate) async fn tenant_record(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    tenant: &str,
    role: &str,
) -> Result<Value, Problem> {
    sqlx::query("SELECT set_config('app.tenant_id',$1,true)")
        .bind(tenant)
        .execute(&mut **tx)
        .await?;
    let row = sqlx::query(
        r#"SELECT id::text, slug, name,
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created
        FROM tenants WHERE id=$1::text::uuid"#,
    )
    .bind(tenant)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    Ok(json!({
        "id": row.try_get::<String,_>("id")?,
        "slug": row.try_get::<String,_>("slug")?,
        "name": row.try_get::<String,_>("name")?,
        "role": role,
        "createdAt": row.try_get::<String,_>("created")?,
    }))
}

fn reply(result: Result<Value, Problem>, id: &RequestId) -> Response {
    match result {
        Ok(value) => Entity(value).into_response(),
        Err(e) => e.response(id),
    }
}
pub async fn me(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    headers: HeaderMap,
) -> Response {
    reply(profile(&app, &headers).await, &id)
}
pub async fn tenant(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    headers: HeaderMap,
    Path(tenant): Path<String>,
) -> Response {
    reply(current_tenant(&app, &headers, &tenant).await, &id)
}
