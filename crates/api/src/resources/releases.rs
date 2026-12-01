//! Tenant-scoped build, CI history and deployment inspection.
mod approval_target;
pub(super) use approval_target::{promotion_target, verify_approval};
mod build_input;
mod compare;
mod deploy;
mod outcome;
mod overview;
mod pick;
mod promotion;
pub(super) use promotion::execute_promotion;
mod record;
mod refresh;
pub(crate) mod schedule;
mod staging;
pub(super) mod staging_view;
mod trace;
pub(super) mod verification;
mod verification_write;
mod workflow_runs;
use super::*;
use super::{change::Change, service_tokens::caller::Caller};
use crate::tenants::issue;
use axum::{Router, routing::MethodRouter};

const SYNC_SCOPE: &str = "Inspected revisions are the head and merge commits of the 20 most recently tracked pull requests of the repository; runs of other commits are not read.";
const BUILDS: &str = concat!(
    include_str!("releases/build_rows.sql"),
    include_str!("releases/builds.sql")
);

#[derive(Clone, Copy, PartialEq)]
enum View {
    Build,
    Builds,
    Deployment,
    Deployments,
    History,
    Live,
    RestoreCandidates,
}
pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/deployments/{deployment_id}/promote",
            axum::routing::post(promotion::handle),
        )
        .route(
            "/v1/deployments/{deployment_id}/refresh",
            axum::routing::post(refresh::handle),
        )
        .route(
            "/v1/builds/{build_id}/ci-history",
            workflow_runs::history::post(true),
        )
        .route(
            "/v1/deployments/{deployment_id}/ci-history",
            workflow_runs::history::post(false),
        )
        .route(
            "/v1/repositories/{repository_id}/sync-builds",
            axum::routing::post(workflow_runs::sync::handle),
        )
        .route(
            "/v1/deployments/{deployment_id}/trace",
            axum::routing::get(trace::handle),
        )
        .route(
            "/v1/deployments/{deployment_id}/checks/{check_id}/remediation-tasks",
            verification_write::recovery::post(false),
        )
        .route(
            "/v1/deployments/{deployment_id}/checks/{check_id}/rollbacks",
            verification_write::recovery::post(true),
        )
        .route(
            "/v1/deployments/{deployment_id}/checks",
            axum::routing::post(verification_write::check),
        )
        .route(
            "/v1/deployments/{deployment_id}/verification-links",
            axum::routing::post(verification_write::link),
        )
        .route(
            "/v1/deployments/{deployment_id}/verification-links/{link_id}/withdraw",
            axum::routing::post(verification_write::withdraw),
        )
        .route(
            "/v1/deployments/{deployment_id}/verification",
            axum::routing::get(verification::get),
        )
        .route(
            "/v1/deployments/{deployment_id}/compare",
            axum::routing::get(compare::handle),
        )
        .route(
            "/v1/deployments/{deployment_id}/promote-verified-staging",
            axum::routing::post(staging::promote),
        )
        .route(
            "/v1/deployments/{deployment_id}/restore-candidates",
            read(View::RestoreCandidates),
        )
        .route(
            "/v1/deployments/{deployment_id}/live-release",
            read(View::Live),
        )
        .route(
            "/v1/companies/{company_id}/release-overview",
            axum::routing::get(overview::overview),
        )
        .route("/v1/builds/{build_id}", read(View::Build))
        .route(
            "/v1/applications/{application_id}/builds",
            read(View::Builds).post(record::handle),
        )
        .route(
            "/v1/applications/{application_id}/ci-history",
            read(View::History),
        )
        .route(
            "/v1/deployments/{deployment_id}",
            read(View::Deployment).patch(deploy::patch),
        )
        .route(
            "/v1/deployments/{deployment_id}/report",
            axum::routing::post(outcome::report),
        )
        .route(
            "/v1/deployments/{deployment_id}/abandon",
            axum::routing::post(outcome::abandon),
        )
        .route(
            "/v1/applications/{application_id}/deployments",
            read(View::Deployments).post(deploy::request),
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
            View::Deployment | View::Live | View::RestoreCandidates => "deploymentId",
            _ => "applicationId",
        },
        key,
    )?;
    let (environment, limit) = if view == View::Deployments {
        deployment_query(raw)?
    } else {
        (None, 1)
    };
    if !matches!(
        view,
        View::Build | View::Deployment | View::Live | View::RestoreCandidates
    ) {
        sqlx::query("SELECT 1 FROM applications WHERE id=$1::text::uuid")
            .bind(&key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    }
    let rows: Vec<String> = match view {
        View::Build | View::Builds => {
            sqlx::query_scalar(BUILDS)
                .bind(&key)
                .bind(view == View::Build)
                .fetch_all(&mut *ctx.tx)
                .await?
        }
        View::Live => {
            sqlx::query_scalar(include_str!("releases/live.sql"))
                .bind(&key)
                .fetch_all(&mut *ctx.tx)
                .await?
        }
        View::RestoreCandidates => {
            sqlx::query_scalar(include_str!("releases/restore_candidates.sql"))
                .bind(&key)
                .bind(false)
                .fetch_all(&mut *ctx.tx)
                .await?
        }
        View::History => {
            sqlx::query_scalar(concat!(
                include_str!("releases/history_rows.sql"),
                include_str!("releases/history.sql")
            ))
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
        View::Build | View::Deployment | View::Live | View::RestoreCandidates => {
            items.pop().ok_or(Problem::Missing)?
        }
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

enum AuditActor<'a> {
    Human,
    Service(Option<&'a Caller>),
}
impl<'a> From<Option<&'a Caller>> for AuditActor<'a> {
    fn from(caller: Option<&'a Caller>) -> Self {
        match caller {
            None => Self::Human,
            Some(caller) => Self::Service(Some(caller)),
        }
    }
}

async fn audit<'a>(
    tx: &mut Tx,
    change: &Change<'_>,
    actor: impl Into<AuditActor<'a>>,
    action: &str,
    event: &str,
    mut metadata: Value,
) -> Result<(), Problem> {
    let actor = actor.into();
    if let AuditActor::Service(Some(c)) = &actor {
        metadata["viaApplicationId"] = json!(c.application);
        metadata["viaCredentialId"] = json!(c.credential);
        metadata["viaClientId"] = json!(c.client);
    }
    let mut payload = metadata.clone();
    payload["id"] = json!(change.key);
    change
        .record_as(
            tx,
            if matches!(actor, AuditActor::Service(_)) {
                "service"
            } else {
                "human"
            },
            action,
            event,
            metadata,
            payload,
        )
        .await
}
