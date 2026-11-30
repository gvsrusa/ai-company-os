use super::{TenantScope, Tx, scope};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
};
use axum::{
    extract::{Extension, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

async fn directory(app: &App, headers: &HeaderMap, tenant: &str) -> Result<Entity, Problem> {
    let TenantScope { mut tx, role, .. } = scope(app, headers, Some(tenant), "tenant.read").await?;
    let reasons = matches!(role.as_str(), "owner" | "admin");
    let items = list(&mut tx, reasons, None).await?;
    tx.commit().await?;
    Ok(Entity(json!({"items":items})))
}

pub async fn members(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tenant): Path<String>,
    headers: HeaderMap,
) -> Response {
    directory(&app, &headers, &tenant)
        .await
        .map(IntoResponse::into_response)
        .unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn list(
    tx: &mut Tx,
    reasons: bool,
    person: Option<&str>,
) -> Result<Vec<Value>, Problem> {
    let rows=sqlx::query(r#"
        SELECT d.user_id::text, d.display_name, d.role, d.state,
               ARRAY(SELECT r.role FROM member_roles r WHERE r.user_id=d.user_id ORDER BY r.role) AS design_roles,
               COALESCE(m.version,1) AS version,
               (SELECT json_build_object('by',suspended_by,'reason',reason,'at',
                    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
                  FROM membership_suspensions WHERE $1 AND d.state='suspended' AND user_id=d.user_id
                  ORDER BY created_at DESC,id DESC LIMIT 1) AS suspension,
               (SELECT json_build_object('by',reinstated_by,'reason',reason,'at',
                    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
                  FROM membership_reinstatements WHERE $1 AND d.state='active' AND user_id=d.user_id
                  ORDER BY created_at DESC,id DESC LIMIT 1) AS reinstatement
          FROM auth.tenant_members() d LEFT JOIN memberships m ON m.user_id=d.user_id
          WHERE ($2::text IS NULL OR d.user_id=$2::text::uuid)
          ORDER BY lower(d.display_name),d.user_id
    "#).bind(reasons).bind(person).fetch_all(&mut **tx).await?;
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        let detail = |col| -> Result<Value, Problem> {
            row.try_get::<Option<String>, _>(col)?
                .map(|s| serde_json::from_str(&s).map_err(|_| Problem::Internal))
                .transpose()
                .map(|v| v.unwrap_or(Value::Null))
        };
        items.push(json!({
            "userId":row.try_get::<String,_>("user_id")?,
            "displayName":row.try_get::<String,_>("display_name")?,
            "role":row.try_get::<String,_>("role")?,
            "state":row.try_get::<String,_>("state")?,
            "designRoles":row.try_get::<Vec<String>,_>("design_roles")?,
            "version":row.try_get::<i32,_>("version")?,
            "suspension":detail("suspension")?,
            "reinstatement":detail("reinstatement")?,
        }));
    }
    Ok(items)
}
