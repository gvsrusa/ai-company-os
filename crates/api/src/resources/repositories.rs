//! Provider observations for a registered repository, taken outside the write transaction.
pub(super) mod github;
pub(super) mod local;
pub(super) mod provider_fields;
mod pull_refresh;
pub(super) use pull_refresh::{Checks, fresh_checks, parse_pull, refresh_with};
pub(super) mod file;
mod webhook;
use super::*;
use crate::tenants::{issue, type_name};
use axum::{Router, extract::Request, routing::post};

pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/repositories/{repository_id}/verify", post(verify))
        .route(
            "/v1/pull-requests/{pull_request_id}/refresh",
            post(pull_refresh::refresh),
        )
        .route("/webhooks/github/{connection_id}", post(webhook::receive))
}

pub(super) struct Info {
    pub(super) provider_id: String,
    pub(super) branch: String,
    pub(super) visibility: &'static str,
    pub(super) head: String,
}

pub(super) struct CommitRange {
    pub status: String,
    pub ahead: u64,
    pub behind: u64,
    pub merge_base: Option<String>,
    pub commits: Vec<String>,
    pub truncated: bool,
}

pub(super) enum CompareFailure {
    MissingRevision,
    Unavailable,
    Refused(String),
}

const COMPARE_LIMIT: usize = 250;

pub(super) fn valid_sha(s: &str) -> bool {
    s.len() == 40
        && s.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

fn connection(req: &Request) -> Result<Option<&str>, Problem> {
    if req.extensions().get::<crate::request::JsonBody>().is_none() {
        return Ok(None);
    }
    let obj = input::object(req)?;
    let mut issues = vec![];
    let id = obj.get("connectionId").and_then(|v| match v.as_str() {
        Some(v) if valid_dto_uuid(v) => Some(v),
        Some(_) => {
            issues.push(issue("connectionId", "Invalid UUID"));
            None
        }
        _ => {
            issues.push(issue(
                "connectionId",
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(Some(v))
                ),
            ));
            None
        }
    });
    input::check_keys(obj, &["connectionId"], &mut issues);
    if !issues.is_empty() {
        return Err(input::invalid(issues));
    }
    Ok(id)
}

async fn verify(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    verify_repository(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn verify_repository(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let repo = uuid_param("repositoryId", key)?;
    let conn = connection(&req)?.map(str::to_owned);
    Ok(Entity(verify_with(app, id, ctx, repo, conn).await?).into_response())
}

pub(super) async fn verify_with(
    app: &App,
    id: &RequestId,
    mut ctx: TenantScope,
    repo: String,
    conn: Option<String>,
) -> Result<Value, Problem> {
    let r=sqlx::query("SELECT provider,company_id::text,owner_name,repo_name FROM repositories WHERE id=$1::text::uuid").bind(&repo).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let owner: &str = r.try_get("owner_name")?;
    let name: &str = r.try_get("repo_name")?;
    let company: &str = r.try_get("company_id")?;
    let provider: &str = r.try_get("provider")?;
    let token = if provider == "local_git" {
        if conn.is_some() {
            return Err(Problem::InvalidInput(
                "Local git repositories are verified without a connection.",
                json!([issue("connectionId", "not used for local git repositories")]),
            ));
        }
        None
    } else {
        let conn = conn.as_deref().ok_or_else(|| {
            Problem::InvalidInput(
                "GitHub repositories need a connection.",
                json!([issue("connectionId", "required")]),
            )
        })?;
        let row=sqlx::query("SELECT provider,status,credential_ref FROM connections WHERE id=$1::text::uuid AND company_id=$2::text::uuid").bind(conn).bind(company).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
        if row.try_get::<&str, _>("status")? != "active" {
            return Err(Problem::ResourceConflict(
                "Verify the connection before using it.",
            ));
        }
        let reference: Option<&str> = row.try_get("credential_ref")?;
        if row.try_get::<&str, _>("provider")? != "github" || reference.is_none() {
            return Err(Problem::ResourceConflict(
                "Repositories are verified through a GitHub connection.",
            ));
        }
        secrets::credential(app, &mut ctx, company, reference, "the API").await?
    };
    ctx.tx.commit().await?;
    let info = observe(app, owner, name, token.as_ref().map(|t| t.as_str())).await?;
    let status = if info.as_ref().is_some_and(|info| !info.head.is_empty()) {
        "verified"
    } else {
        "unreachable"
    };
    let change = change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &repo,
        kind: "repository",
        version: 1,
    };
    let mut tx = change.transaction(&app.db).await?;
    let provider_id:Option<String>=sqlx::query_scalar("UPDATE repositories SET verification_status=$2,observed_at=date_trunc('milliseconds',clock_timestamp()),source_system=$3,connection_id=CASE WHEN $3='local_git' THEN connection_id ELSE $4::text::uuid END,provider_repo_id=coalesce($5,provider_repo_id),default_branch=coalesce($6,default_branch),visibility=coalesce($7,visibility) WHERE id=$1::text::uuid RETURNING provider_repo_id")
            .bind(&repo).bind(status).bind(provider).bind(conn).bind(info.as_ref().map(|r|&r.provider_id)).bind(info.as_ref().map(|r|&r.branch)).bind(info.as_ref().map(|r|r.visibility)).fetch_optional(&mut *tx).await?.ok_or(Problem::Missing)?;
    change
        .record_as(
            &mut tx,
            if ctx.role == "service" {
                "service"
            } else {
                "human"
            },
            "repository.verified",
            "RepositoryVerified",
            json!({"status":status,"providerRepoId":provider_id}),
            json!({"id":repo,"status":status,"providerRepoId":provider_id}),
        )
        .await?;
    let dto: String = sqlx::query_scalar(catalog::REPOSITORY)
        .bind(&repo)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    serde_json::from_str(&dto).map_err(|_| Problem::Internal)
}

pub(super) async fn observe(
    app: &App,
    owner: &str,
    name: &str,
    token: Option<&str>,
) -> Result<Option<Info>, Problem> {
    match token {
        Some(token) => github::observe(app.provider_http.as_ref(), owner, name, token).await,
        None => local::observe(app.local_git_root.as_deref(), owner, name).await,
    }
}
