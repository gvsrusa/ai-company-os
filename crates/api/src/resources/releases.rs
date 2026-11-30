//! Tenant-scoped build, CI history and deployment inspection.
use super::*;
use crate::tenants::issue;
use axum::{Router, routing::MethodRouter};

const SYNC_SCOPE: &str = "Inspected revisions are the head and merge commits of the 20 most recently tracked pull requests of the repository; runs of other commits are not read.";

#[derive(Clone, Copy, PartialEq)]
enum View {
    Build,
    Builds,
    Deployment,
    Deployments,
    History,
}
pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/builds/{build_id}", read(View::Build))
        .route(
            "/v1/applications/{application_id}/builds",
            read(View::Builds),
        )
        .route(
            "/v1/applications/{application_id}/ci-history",
            read(View::History),
        )
        .route("/v1/deployments/{deployment_id}", read(View::Deployment))
        .route(
            "/v1/applications/{application_id}/deployments",
            read(View::Deployments),
        )
}
fn read(view: View) -> MethodRouter<App> {
    axum::routing::get(
        move |State(app): State<App>,
              Extension(id): Extension<RequestId>,
              headers: HeaderMap,
              Path(key): Path<String>,
              RawQuery(raw): RawQuery| async move {
            fetch(
                &app,
                &headers,
                &key,
                raw.as_deref().unwrap_or_default(),
                view,
            )
            .await
            .unwrap_or_else(|p| p.response(&id))
        },
    )
}
fn docs(rows: Vec<String>) -> Result<Vec<Value>, Problem> {
    rows.iter()
        .map(|s| serde_json::from_str(s).map_err(|_| Problem::Internal))
        .collect()
}
fn deployment_query(raw: &str) -> Result<(Option<String>, i64), Problem> {
    let fields = query::fields(raw);
    let mut errors = vec![];
    let environment = fields.get("environment").and_then(Value::as_str);
    if fields.contains_key("environment")
        && !matches!(environment, Some("development" | "staging" | "production"))
    {
        errors.push(issue(
            "environment",
            r#"Invalid option: expected one of "development"|"staging"|"production""#,
        ));
    }
    let limit = query::integer(&fields, "limit", 50, 1, Some(100), &mut errors);
    input::check_keys(&fields, &["environment", "limit"], &mut errors);
    if errors.is_empty() {
        Ok((environment.map(String::from), limit))
    } else {
        Err(input::invalid(errors))
    }
}
async fn fetch(
    app: &App,
    headers: &HeaderMap,
    key: &str,
    raw: &str,
    view: View,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "catalog.read").await?;
    let key = uuid_param(
        match view {
            View::Build => "buildId",
            View::Deployment => "deploymentId",
            _ => "applicationId",
        },
        key,
    )?;
    let (environment, limit) = if view == View::Deployments {
        deployment_query(raw)?
    } else {
        (None, 1)
    };
    if !matches!(view, View::Build | View::Deployment) {
        sqlx::query("SELECT 1 FROM applications WHERE id=$1::text::uuid")
            .bind(&key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    }
    let rows: Vec<String> = match view {
        View::Build | View::Builds => {
            sqlx::query_scalar(include_str!("releases/builds.sql"))
                .bind(&key)
                .bind(view == View::Build)
                .fetch_all(&mut *ctx.tx)
                .await?
        }
        View::History => {
            sqlx::query_scalar(include_str!("releases/history.sql"))
                .bind(&key)
                .fetch_all(&mut *ctx.tx)
                .await?
        }
        View::Deployment | View::Deployments => {
            sqlx::query_scalar(include_str!("releases/deployments.sql"))
                .bind(&key)
                .bind(view == View::Deployment)
                .bind(environment)
                .bind(limit)
                .fetch_all(&mut *ctx.tx)
                .await?
        }
    };
    let mut items = docs(rows)?;
    let body = match view {
        View::Build | View::Deployment => items.pop().ok_or(Problem::Missing)?,
        View::History | View::Deployments => json!({"items":items}),
        View::Builds => {
            let syncs = docs(
                sqlx::query_scalar(include_str!("releases/syncs.sql"))
                    .bind(&key)
                    .fetch_all(&mut *ctx.tx)
                    .await?,
            )?;
            json!({"items":items,"syncs":syncs,"syncScope":SYNC_SCOPE})
        }
    };
    ctx.tx.commit().await?;
    Ok(if view == View::Deployment {
        write::versioned(body)
    } else {
        Entity(body).into_response()
    })
}
