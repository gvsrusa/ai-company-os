pub(in crate::resources) mod criterion_evidence;
mod detail;
mod transition;
pub(super) use detail::run_view;
mod edit;
pub(super) use edit::attach_for_plan;
mod evidence;
pub(super) use evidence::{latest_pull, pull_dto};
mod fields;
pub(super) use fields::content as task_content;
mod intent;
pub(super) use intent::{Mode as AuthorizationMode, record as authorize_run};
mod list;
mod start;
use super::*;
use crate::{idempotency::PostKey, tenants::issue};
use axum::{
    Router,
    extract::Request,
    http::StatusCode,
    routing::{patch, post},
};
pub(super) use start::{
    ProviderHead, Ready, mark_ready, released, settle, start_followup, start_plan_task,
};

pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/tasks/{task_id}/transitions", post(transition::handle))
        .route(
            "/v1/projects/{project_id}/tasks",
            post(create).get(list::handler),
        )
        .route("/v1/tasks/{task_id}", patch(edit::update).get(detail::task))
        .route(
            "/v1/tasks/{task_id}/evidence",
            axum::routing::get(evidence::task),
        )
        .route(
            "/v1/tasks/{task_id}/criterion-evidence",
            axum::routing::get(criterion_evidence::read),
        )
        .route(
            "/v1/tasks/{task_id}/criterion-evidence/png",
            axum::routing::get(criterion_evidence::png),
        )
        .route(
            "/v1/pull-requests/{pull_request_id}",
            axum::routing::get(evidence::pull),
        )
        .route(
            "/v1/tasks/{task_id}/run-intent",
            axum::routing::delete(intent::cancel).put(intent::put),
        )
        .route("/v1/tasks/{task_id}/run-intent/renew", post(intent::renew))
        .route("/v1/tasks/{task_id}/runs", post(start::direct))
        .route("/v1/agent-runs/{run_id}", axum::routing::get(detail::run))
}
async fn view(tx: &mut Tx, key: &str, lock: bool) -> Result<Value, Problem> {
    let sql = if lock {
        concat!(
            "SELECT ",
            include_str!("tasks/task.sql"),
            " FROM tasks t ",
            " WHERE t.id=$1::text::uuid FOR UPDATE OF t"
        )
    } else {
        concat!(
            "SELECT ",
            include_str!("tasks/task.sql"),
            " FROM tasks t ",
            " WHERE t.id=$1::text::uuid"
        )
    };
    let raw: String = sqlx::query_scalar(sql)
        .bind(key)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    serde_json::from_str(&raw).map_err(|_| Problem::Internal)
}
fn privileged(role: &str) -> bool {
    matches!(role, "owner" | "admin")
}
async fn reviewer(ctx: &mut TenantScope, reviewer: Option<&str>) -> Result<(), Problem> {
    let Some(reviewer) = reviewer else {
        return Ok(());
    };
    let row: Option<(String, String)> =
        sqlx::query_as("SELECT role,state FROM memberships WHERE user_id=$1::text::uuid")
            .bind(reviewer)
            .fetch_optional(&mut *ctx.tx)
            .await?;
    let (role, state) = row
        .as_ref()
        .map(|(r, s)| (Some(r.as_str()), Some(s.as_str())))
        .unwrap_or_default();
    if let Some((reason, text)) = project_insights::ineligibility(role, state) {
        let text = if reason == "service_principal" {
            "is not a member of this organization".into()
        } else {
            text
        };
        return Err(Problem::ValidationDetail(
            format!(
                "reviewerUserId must be an active member who may review work; this person {text}."
            ),
            json!([issue("reviewerUserId", &text)]),
        ));
    }
    if reviewer.eq_ignore_ascii_case(&ctx.user) && !privileged(&ctx.role) {
        return Err(Problem::ForbiddenDetail(
            "You cannot name yourself reviewer; ask another member or an owner/admin to review.",
        ));
    }
    Ok(())
}
async fn owner(tx: &mut Tx, repo: &str) -> Result<Option<String>, Problem> {
    Ok(sqlx::query_scalar("SELECT a.owning_project_id::text FROM repositories r JOIN applications a ON a.id=r.application_id WHERE r.id=$1::text::uuid")
        .bind(repo).fetch_optional(&mut **tx).await?)
}
async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    req: Request,
) -> Response {
    insert(&app, &id, &project, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn insert(
    app: &App,
    id: &RequestId,
    project: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let project = uuid_param("projectId", project)?;
    let data = fields::parse(&req, true)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((code, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return write::response(code, body);
    }
    let company: String =
        sqlx::query_scalar("SELECT company_id::text FROM projects WHERE id=$1::text::uuid")
            .bind(&project)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    if let Some(repo) = data["repositoryId"].as_str()
        && owner(&mut ctx.tx, repo).await?.ok_or(Problem::Missing)? != project
    {
        return Err(Problem::ForbiddenDetail(
            "This repository belongs to another team’s application. Raise a capability request instead.",
        ));
    }
    reviewer(&mut ctx, data["reviewerUserId"].as_str()).await?;
    let key:String=sqlx::query_scalar("INSERT INTO tasks(tenant_id,company_id,project_id,title,description,acceptance_criteria,repository_id,design_brief_id,reviewer_user_id,source,created_by)
        SELECT $1::text::uuid,$2::text::uuid,$3::text::uuid,p->>'title',p->>'description',p->'acceptanceCriteria',(p->>'repositoryId')::uuid,(p->>'designBriefId')::uuid,(p->>'reviewerUserId')::uuid,'human',$4::text::uuid
        FROM (VALUES($5::text::jsonb)) body(p) RETURNING id::text")
        .bind(&ctx.tenant).bind(company).bind(&project).bind(&ctx.user).bind(data.to_string()).fetch_one(&mut *ctx.tx).await
        .map_err(|e|if e.as_database_error().is_some_and(|d|d.is_foreign_key_violation()){Problem::MissingDetail("The repository or design brief was not found in this company.")}else{e.into()})?;
    let dto = view(&mut ctx.tx, &key, false).await?;
    change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"task",version:1}.record(&mut ctx.tx,"task.created","TaskCreated",json!({"projectId":project,"title":dto["title"],"source":dto["source"],"reviewerUserId":dto["reviewerUserId"]}),json!({"taskId":key,"projectId":project})).await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::CREATED, dto)
}
