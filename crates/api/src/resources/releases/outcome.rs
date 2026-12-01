use super::*;
use crate::resources::service_tokens::caller::ingest_scope;
use axum::extract::Request;

pub(super) async fn report(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    finish(&app, &id, &key, req, false)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
pub(super) async fn abandon(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    finish(&app, &id, &key, req, true)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
enum Outcome {
    Abandon(String),
    Report {
        outcome: String,
        detail: Option<String>,
        environment_url: Option<String>,
        log_url: Option<String>,
    },
}
impl Outcome {
    fn parse(req: &Request, abandon: bool) -> Result<Self, Problem> {
        let obj = input::object(req)?;
        let mut errors = Vec::new();
        let result = if abandon {
            let reason = input::text(obj.get("reason"), "reason", 1, 1000, &mut errors);
            input::check_keys(obj, &["reason"], &mut errors);
            Self::Abandon(reason.unwrap_or_default().into())
        } else {
            let outcome = obj.get("outcome").and_then(Value::as_str);
            if !matches!(outcome, Some("succeeded" | "failed")) {
                errors.push(issue(
                    "outcome",
                    r#"Invalid option: expected one of "succeeded"|"failed""#,
                ));
            }
            let detail = if obj.contains_key("detail") {
                input::text(obj.get("detail"), "detail", 1, 1000, &mut errors).map(str::to_owned)
            } else {
                None
            };
            let mut url = |key| {
                super::build_input::http_url(obj, key, &mut errors)
                    .filter(|s| s.starts_with("https://") || s.starts_with("http://"))
                    .map(str::to_owned)
            };
            let environment_url = url("environmentUrl");
            let log_url = url("logUrl");
            input::check_keys(
                obj,
                &["outcome", "detail", "environmentUrl", "logUrl"],
                &mut errors,
            );
            Self::Report {
                outcome: outcome.unwrap_or_default().into(),
                detail,
                environment_url,
                log_url,
            }
        };
        if errors.is_empty() {
            Ok(result)
        } else {
            Err(input::invalid(errors))
        }
    }
}
async fn finish(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
    abandon: bool,
) -> Result<Response, Problem> {
    let (mut ctx, service) = if abandon {
        (
            scope(app, req.headers(), None, "approval.decide").await?,
            None,
        )
    } else {
        ingest_scope(app, req.headers(), "catalog.write", "deployments.report").await?
    };
    let key = uuid_param("deploymentId", key)?;
    let expected = write::expected(req.headers())?;
    let outcome = Outcome::parse(&req, abandon)?;
    if abandon && !matches!(ctx.role.as_str(), "owner" | "admin") {
        return Err(Problem::ForbiddenDetail(
            "Only an owner or admin can abandon a deployment.",
        ));
    }
    let row=sqlx::query("SELECT application_id::text,environment,status,provider,external_id,revision,version,approval_request_id::text,rolls_back_deployment_id::text
        FROM deployments WHERE id=$1::text::uuid FOR UPDATE NOWAIT").bind(&key).fetch_optional(&mut *ctx.tx).await.map_err(deploy::lock_error)?.ok_or(Problem::Missing)?;
    let application: &str = row.try_get("application_id")?;
    let env: &str = row.try_get("environment")?;
    let status: &str = row.try_get("status")?;
    let provider: Option<&str> = row.try_get("provider")?;
    let revision: &str = row.try_get("revision")?;
    if let Some(c) = &service {
        if c.application != application {
            return Err(Problem::Missing);
        }
        if env == "production" {
            return Err(Problem::ForbiddenDetail(
                "A production deployment outcome is reported by an owner or admin, not by the application.",
            ));
        }
        if c.environment != env {
            return Err(Problem::ForbiddenMessage(format!(
                "This credential was issued for {}; it does not report {env} deployments.",
                c.environment
            )));
        }
    }
    if i64::from(row.try_get::<i32, _>("version")?) != expected {
        return Err(Problem::PreconditionFailed(
            "If-Match does not match the current version.",
            None,
        ));
    }
    let (action, event, metadata, version) = match outcome {
        Outcome::Abandon(reason) => {
            if !matches!(status, "in_progress" | "approved") {
                return Err(Problem::LifecycleConflict(format!(
                    "This deployment is {status}; only an approved or in-progress deployment can be abandoned."
                )));
            }
            sqlx::query("SELECT set_config('app.deployment_outcome','abandon',true)")
                .execute(&mut *ctx.tx)
                .await?;
            let version=sqlx::query_scalar("UPDATE deployments SET status='failed',finished_at=now(),status_detail=$2 WHERE id=$1::text::uuid RETURNING version").bind(&key).bind(format!("Abandoned: {reason}")).fetch_one(&mut *ctx.tx).await?;
            sqlx::query("SELECT set_config('app.deployment_outcome','',true)")
                .execute(&mut *ctx.tx)
                .await?;
            (
                "deployment.abandoned",
                "DeploymentAbandoned",
                json!({"applicationId":application,"environment":env,"revision":revision,"provider":provider,"externalId":row.try_get::<Option<&str>,_>("external_id")?,"previousStatus":status,"reason":reason}),
                version,
            )
        }
        Outcome::Report {
            outcome,
            detail,
            environment_url,
            log_url,
        } => {
            if provider == Some("github") {
                return Err(Problem::ResourceConflict(
                    "This deployment is recorded on GitHub; its outcome is read from GitHub (refresh), not reported.",
                ));
            }
            if status != "in_progress" {
                return Err(Problem::LifecycleConflict(format!(
                    "This deployment is {status}; only an in-progress deployment has an outcome to report."
                )));
            }
            let success = outcome == "succeeded";
            if success && env == "production" {
                if !matches!(ctx.role.as_str(), "admin" | "owner") {
                    return Err(Problem::ForbiddenDetail(
                        "Only an owner or admin can report a production deployment succeeded.",
                    ));
                }
                let requested:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM approval_requests WHERE id=$1::text::uuid AND requested_by_type='human' AND requested_by_id=$2::text::uuid)")
                    .bind(row.try_get::<Option<&str>,_>("approval_request_id")?).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
                if requested {
                    return Err(Problem::ForbiddenDetail(
                        "You asked for this promotion; someone else must report it succeeded.",
                    ));
                }
            }
            let dto = complete(
                &mut ctx,
                id,
                &key,
                service.as_ref(),
                Completion {
                    outcome: &outcome,
                    detail: &detail.unwrap_or_else(|| format!("Reported {outcome}.")),
                    environment_url: environment_url.as_deref(),
                    log_url: log_url.as_deref(),
                    source: "report",
                },
            )
            .await?;
            ctx.tx.commit().await?;
            return Ok(write::versioned(dto));
        }
    };
    let change = Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "deployment",
        version,
    };
    audit(
        &mut ctx.tx,
        &change,
        service.as_ref(),
        action,
        event,
        metadata,
    )
    .await?;
    let dto = deploy::detail(&mut ctx.tx, &key).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}

pub(super) struct Completion<'a> {
    pub outcome: &'a str,
    pub detail: &'a str,
    pub environment_url: Option<&'a str>,
    pub log_url: Option<&'a str>,
    pub source: &'static str,
}
pub(super) async fn complete(
    ctx: &mut TenantScope,
    id: &RequestId,
    key: &str,
    service: Option<&Caller>,
    completion: Completion<'_>,
) -> Result<Value, Problem> {
    let success = completion.outcome == "succeeded";
    let row=sqlx::query("UPDATE deployments SET status=$2,finished_at=date_trunc('milliseconds',clock_timestamp()),status_detail=$3,
        environment_url=coalesce($4,environment_url),log_url=coalesce($5,log_url) WHERE id=$1::text::uuid
        RETURNING version,rolls_back_deployment_id::text,application_id::text,environment,revision")
        .bind(key).bind(completion.outcome).bind(completion.detail).bind(completion.environment_url).bind(completion.log_url).fetch_one(&mut *ctx.tx).await?;
    let prior: Option<&str> = row.try_get("rolls_back_deployment_id")?;
    let rolled_back = if success && prior.is_some() {
        sqlx::query_scalar::<_,String>("UPDATE deployments SET status='rolled_back' WHERE id=$1::text::uuid AND status='succeeded' RETURNING id::text")
            .bind(prior).fetch_optional(&mut *ctx.tx).await?
    } else {
        None
    };
    let change = Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key,
        kind: "deployment",
        version: row.try_get("version")?,
    };
    let (action, event) = if success {
        ("deployment.succeeded", "DeploymentSucceeded")
    } else {
        ("deployment.failed", "DeploymentFailed")
    };
    let revision: &str = row.try_get("revision")?;
    let actor = || {
        if ctx.role == "service" {
            AuditActor::Service(service)
        } else {
            AuditActor::Human
        }
    };
    audit(&mut ctx.tx,&change,actor(),action,event,json!({"applicationId":row.try_get::<&str,_>("application_id")?,
        "environment":row.try_get::<&str,_>("environment")?,"revision":revision,"source":completion.source,"rolledBack":rolled_back})).await?;
    if let Some(prior) = rolled_back {
        audit(
            &mut ctx.tx,
            &Change {
                key: &prior,
                version: 1,
                ..change
            },
            actor(),
            "deployment.rolled_back",
            "DeploymentRolledBack",
            json!({"byDeploymentId":key,"revision":revision}),
        )
        .await?;
    }
    deploy::detail(&mut ctx.tx, key).await
}
