#[path = "blocker_impact.rs"]
pub(in crate::resources) mod blocker_impact;
#[path = "dashboard.rs"]
mod dashboard;
use super::{Page, PageKind, Position, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
};
use axum::{
    Router,
    extract::{Extension, Path, RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/blocker-impact",
            get(blocker_impact::handler),
        )
        .route(
            "/v1/tenants/{tenant_id}/reviewer-candidates",
            get(candidates),
        )
        .route("/v1/tasks/{task_id}/reviewer-assignment", get(assignment))
        .route(
            "/v1/projects/{project_id}/dashboard",
            get(dashboard::handler),
        )
        .route("/v1/projects/{project_id}/timeline", get(timeline))
}

async fn candidates(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tenant): Path<String>,
    headers: HeaderMap,
) -> Response {
    read_candidates(&app, &headers, &tenant)
        .await
        .map(IntoResponse::into_response)
        .unwrap_or_else(|e| e.response(&id))
}

async fn read_candidates(app: &App, headers: &HeaderMap, tenant: &str) -> Result<Entity, Problem> {
    let mut ctx = scope(app, headers, Some(tenant), "tenant.read").await?;
    let roles = review_roles();
    let rows = sqlx::query(
        "SELECT user_id::text,display_name,role FROM auth.tenant_members()
            WHERE state='active' AND role=ANY($1::text[]) ORDER BY display_name,user_id",
    )
    .bind(&roles)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let mut items = Vec::with_capacity(rows.len());
    for r in rows {
        items.push(json!({"userId":r.try_get::<&str,_>("user_id")?,
                "displayName":r.try_get::<&str,_>("display_name")?,"role":r.try_get::<&str,_>("role")?}));
    }
    ctx.tx.commit().await?;
    Ok(Entity(json!({"roles":roles,"items":items})))
}

pub(super) fn review_roles() -> Vec<&'static str> {
    ["owner", "admin", "member", "auditor"]
        .into_iter()
        .filter(|role| aicos_authz::can(role, "task.review"))
        .collect()
}

pub(super) fn ineligibility(
    role: Option<&str>,
    state: Option<&str>,
) -> Option<(&'static str, String)> {
    let (reason, text) = match (role, state) {
        (None, _) => ("not_a_member", "is not a member of this organization"),
        (Some("service"), _) => (
            "service_principal",
            "is the service principal, not a person",
        ),
        (_, Some("suspended")) => ("suspended", "is suspended"),
        (_, s) if s != Some("active") => ("invited", "has not joined yet"),
        (Some(role), _) if !aicos_authz::can(role, "task.review") => {
            let label = if role == "auditor" {
                "an auditor".into()
            } else {
                format!("a {role}")
            };
            return Some((
                "role_cannot_review",
                format!("is {label}, a role that cannot accept or send back work"),
            ));
        }
        _ => return None,
    };
    Some((reason, text.into()))
}

async fn assignment(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    headers: HeaderMap,
) -> Response {
    read_assignment(&app, &headers, &task)
        .await
        .map(IntoResponse::into_response)
        .unwrap_or_else(|e| e.response(&id))
}

async fn read_assignment(app: &App, headers: &HeaderMap, task: &str) -> Result<Entity, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let task = uuid_param("taskId", task)?;
    let row = sqlx::query("SELECT t.version,t.state,t.reviewer_user_id::text,m.role,m.state AS membership_state
            FROM tasks t LEFT JOIN memberships m ON m.tenant_id=t.tenant_id AND m.user_id=t.reviewer_user_id
            WHERE t.id=$1::text::uuid").bind(&task).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let state: &str = row.try_get("state")?;
    let reviewer: Option<&str> = row.try_get("reviewer_user_id")?;
    let reason = if reviewer.is_some() {
        ineligibility(row.try_get("role")?, row.try_get("membership_state")?)
    } else {
        None
    };
    let status = match (reviewer, &reason) {
        (None, _) => "none",
        (_, Some(_)) => "ineligible",
        _ => "eligible",
    };
    let may_reassign = !matches!(state, "accepted" | "cancelled")
        && aicos_authz::can(&ctx.role, "task.write")
        && (reviewer.is_none_or(|user| user == ctx.user)
            || matches!(ctx.role.as_str(), "owner" | "admin"));
    let body = json!({"taskId":task,"taskVersion":row.try_get::<i32,_>("version")?,"taskState":state,
            "reviewerUserId":reviewer,"status":status,"reason":reason.as_ref().map(|r| r.0),
            "detail":reason.map(|(_,text)| format!("The named reviewer {text}.")), "mayReassign":may_reassign,
            "observedAt":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis,true)});
    ctx.tx.commit().await?;
    Ok(Entity(body))
}

async fn timeline(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    read_timeline(&app, &headers, &project, raw)
        .await
        .map(IntoResponse::into_response)
        .unwrap_or_else(|e| e.response(&id))
}

async fn read_timeline(
    app: &App,
    headers: &HeaderMap,
    project: &str,
    raw: Option<String>,
) -> Result<Entity, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let page = Page::parse(raw.as_deref().unwrap_or_default(), PageKind::Standard)?;
    let project = uuid_param("projectId", project)?;
    let list_scope = format!("timeline:{}:{project}", ctx.tenant);
    let after: Option<Position> = page
        .cursor
        .as_ref()
        .map(|c| {
            app.cursors
                .open(&list_scope, c)
                .and_then(|s| serde_json::from_str(&s).ok())
                .ok_or(Problem::Cursor)
        })
        .transpose()?;
    sqlx::query("SELECT 1 FROM projects WHERE id=$1::text::uuid")
        .bind(&project)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let rows = sqlx::query(include_str!("timeline.sql"))
        .bind(project)
        .bind(after.as_ref().map(|p| &p.ts))
        .bind(after.as_ref().map(|p| &p.id))
        .bind((page.limit + 1) as i64)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let mut items = Vec::with_capacity(page.limit.min(rows.len()));
    for row in rows.iter().take(page.limit) {
        items.push(
            serde_json::from_str::<Value>(row.try_get("item")?).map_err(|_| Problem::Internal)?,
        );
    }
    let next = if rows.len() > page.limit {
        let last = &rows[page.limit - 1];
        let position = Position {
            ts: last.try_get("cursor_ts")?,
            id: last.try_get("id")?,
        };
        Some(app.cursors.seal(
            &list_scope,
            &serde_json::to_string(&position).map_err(|_| Problem::Internal)?,
        ))
    } else {
        None
    };
    ctx.tx.commit().await?;
    Ok(Entity(json!({"items":items,"nextCursor":next})))
}
