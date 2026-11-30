use super::*;
use crate::resources::{
    approvals::{self, Effect},
    repositories::github::repository_url,
};
mod github;

fn str_field<'a>(d: &'a Value, k: &str) -> Result<&'a str, Problem> {
    d[k].as_str().ok_or(Problem::Internal)
}
const STALE: Problem =
    Problem::PreconditionFailed("If-Match does not match the current version.", None);
fn exact(t: &Value, d: &Value) -> bool {
    ["revision", "artifactDigest"].iter().all(|k| t[k] == d[k])
        && ["artifactId", "buildId"]
            .iter()
            .all(|k| t.get(*k).is_none_or(|v| v == &d[*k]))
        && t["stagingEvidence"]["deploymentId"] == d["stagingDeploymentId"]
        && t["stagingEvidence"]["checkId"] == d["stagingCheckId"]
}
pub(super) async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    direct(&app, &id, &key, headers)
        .await
        .map(write::versioned)
        .unwrap_or_else(|p| p.response(&id))
}
async fn direct(
    app: &App,
    id: &RequestId,
    key: &str,
    headers: HeaderMap,
) -> Result<Value, Problem> {
    let mut ctx = scope(app, &headers, None, "approval.decide").await?;
    let key = uuid_param("deploymentId", key)?;
    let expected = write::expected(&headers)?;
    let d = deploy::detail(&mut ctx.tx, &key).await?;
    if d["version"] != expected {
        return Err(STALE);
    }
    let status = str_field(&d, "status")?;
    if status != "requested" {
        return Err(Problem::LifecycleConflict(format!(
            "This deployment is {status}; only a requested deployment can be promoted."
        )));
    }
    let env = str_field(&d, "environment")?;
    let company = str_field(&d, "companyId")?;
    if d["requiresApproval"] == true {
        let rows:Vec<(String,i32,String)>=sqlx::query_as("SELECT id::text,version,target::text FROM approval_requests WHERE company_id=$1::text::uuid AND action='deployment.promote' AND status='approved' AND target->>'deploymentId'=$2 ORDER BY created_at DESC")
            .bind(company).bind(&key).fetch_all(&mut *ctx.tx).await?;
        let mut choice = rows.first();
        for row in &rows {
            let target: Value = serde_json::from_str(&row.2).map_err(|_| Problem::Internal)?;
            if exact(&target, &d) {
                choice = Some(row);
                break;
            }
        }
        let (approval,version,_)=choice.ok_or_else(||Problem::ApprovalConflict("approval_required",format!("Promotion to {env} needs an approved deployment.promote request for this deployment, revision and artifact. Raise one with POST /v1/companies/{company}/approval-requests.")))?;
        ctx.tx.commit().await?;
        let ctx = scope(app, &headers, None, "approval.decide").await?;
        approvals::execute(app, ctx, id, approval, (*version).into()).await?;
        let mut ctx = scope(app, &headers, None, "approval.decide").await?;
        let dto = deploy::detail(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        return Ok(dto);
    }
    deploy::lock(&mut ctx.tx, &key).await?;
    let d = deploy::detail(&mut ctx.tx, &key).await?;
    if d["version"] != expected {
        return Err(STALE);
    }
    if d["requiresApproval"] == true {
        return Err(Problem::ApprovalConflict(
            "approval_required",
            format!("Promotion to {env} needs an approved deployment.promote request."),
        ));
    }
    let staging = json!({"deploymentId":key,"stagingEvidence":{"deploymentId":d["stagingDeploymentId"],"checkId":d["stagingCheckId"]}});
    approval_target::verify_staging(&mut ctx.tx, &staging).await?;
    let result = perform(app, &mut ctx, id, &d, None).await?;
    ctx.tx.commit().await?;
    result
}

pub(in crate::resources) async fn execute_promotion(
    app: &App,
    ctx: &mut TenantScope,
    id: &RequestId,
    request: &str,
    company: &str,
    t: &Value,
) -> Result<Effect, Problem> {
    if !approval_target::valid(t) {
        return Err(Problem::Internal);
    }
    let key = str_field(t, "deploymentId")?;
    let gone = || Effect::failed("The approved deployment no longer exists as approved.");
    match deploy::lock(&mut ctx.tx, key).await {
        Err(Problem::Missing) => return Ok(gone()),
        result => result?,
    }
    let d = deploy::detail(&mut ctx.tx, key).await?;
    if d["companyId"] != company
        || d["applicationId"] != t["applicationId"]
        || d["environment"] != t["environment"]
    {
        return Ok(gone());
    }
    if [
        "revision",
        "artifactDigest",
        "artifactId",
        "buildId",
        "repositoryId",
    ]
    .iter()
    .any(|k| t.get(*k).is_some_and(|v| v != &d[*k]))
    {
        return Ok(Effect::failed(format!(
            "The deployment changed after approval (now {} / {}, build {}). Request a new approval for the new artifact.",
            &str_field(&d, "revision")?[..12],
            &str_field(&d, "artifactDigest")?[..19],
            &str_field(&d, "buildId")?[..8]
        )));
    }
    let status = str_field(&d, "status")?;
    if status != "requested" {
        return Ok(Effect::failed(format!(
            "The deployment is {status}; only a requested deployment can be promoted."
        )));
    }
    match approval_target::verify_staging(&mut ctx.tx, t).await {
        Err(p @ (Problem::StagingStale(_) | Problem::ApprovalConflict(_, _))) => {
            return Ok(Effect::Failed(p));
        }
        r => r?,
    }
    let d = match perform(app, ctx, id, &d, Some((request, t))).await? {
        Ok(d) => d,
        Err(p) => return Ok(Effect::Failed(p)),
    };
    Ok(Effect::recorded(
        if d["provider"] == "github" {
            "github:deployments"
        } else {
            "platform:deployment-record"
        },
        d["externalUrl"].as_str().map(str::to_owned),
        json!({"deploymentId":d["id"],"status":d["status"],"provider":d["provider"],"externalId":d["externalId"],"revision":d["revision"],"artifactDigest":d["artifactDigest"],"environment":d["environment"]}),
    ))
}
async fn moot(tx: &mut Tx, d: &Value) -> Result<Option<String>, Problem> {
    let Some(prior) = d["rollsBackDeploymentId"].as_str() else {
        return Ok(None);
    };
    let status: Option<(String, bool)> = sqlx::query_as(
        "SELECT status,finished_at IS NOT NULL FROM deployments WHERE id=$1::text::uuid",
    )
    .bind(prior)
    .fetch_optional(&mut **tx)
    .await?;
    if !status
        .as_ref()
        .is_some_and(|(s, finished)| s == "succeeded" && *finished)
    {
        return Ok(Some(format!(
            "The deployment this rollback was meant to replace is {}, so the rollback no longer applies. Request a new one from what is live now.",
            status.as_ref().map(|s| s.0.as_str()).unwrap_or("gone")
        )));
    }
    let later:Option<String>=sqlx::query_scalar("SELECT revision FROM deployments WHERE application_id=$1::text::uuid AND environment=$2 AND status='succeeded' AND id<>$3::text::uuid AND finished_at>(SELECT finished_at FROM deployments WHERE id=$3::text::uuid) ORDER BY finished_at DESC LIMIT 1")
        .bind(d["applicationId"].as_str()).bind(d["environment"].as_str()).bind(prior).fetch_optional(&mut **tx).await?;
    Ok(later.map(|revision|format!("A newer release ({}) went live in {} after this rollback was requested, so it no longer applies. Request a new one from what is live now.",workflow_runs::clip(&revision,12),d["environment"].as_str().unwrap_or_default())))
}
async fn perform(
    app: &App,
    ctx: &mut TenantScope,
    id: &RequestId,
    d: &Value,
    bound: Option<(&str, &Value)>,
) -> Result<Result<Value, Problem>, Problem> {
    let key = str_field(d, "id")?;
    let env = str_field(d, "environment")?;
    let app_id = str_field(d, "applicationId")?;
    let company = str_field(d, "companyId")?;
    let revision = str_field(d, "revision")?;
    if d["status"] != "requested" {
        return Err(Problem::LifecycleConflict(format!(
            "This deployment is {}; only a requested deployment can be promoted.",
            str_field(d, "status")?
        )));
    }
    if !d["rollsBackDeploymentId"].is_null() && d["restoresDeploymentId"].is_null() {
        return Err(Problem::ResourceConflict(
            "This rollback does not name the earlier deployment it restores. Choose it (PATCH the deployment with restoresDeploymentId) before promoting.",
        ));
    }
    let locked: bool =
        sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(hashtextextended($1,0))")
            .bind(format!("deployment-live:{app_id}:{env}"))
            .fetch_one(&mut *ctx.tx)
            .await?;
    if !locked {
        return Err(Problem::LifecycleConflict(format!(
            "Another release change of this application in {env} is being recorded. Try again shortly."
        )));
    }
    if let Some(m) = moot(&mut ctx.tx, d).await? {
        return Ok(Err(Problem::LifecycleConflict(m)));
    }
    if let Some((_, t)) = bound {
        match approval_target::verify_predecessor(&mut ctx.tx, t).await {
            Err(p @ Problem::ApprovalConflict(_, _)) => return Ok(Err(p)),
            r => r?,
        }
    }
    let active:Option<String>=sqlx::query_scalar("SELECT id::text FROM deployments WHERE application_id=$1::text::uuid AND environment=$2 AND status IN ('approved','in_progress') LIMIT 1").bind(app_id).bind(env).fetch_optional(&mut *ctx.tx).await?;
    if let Some(active) = active {
        return Err(Problem::LifecycleConflict(format!(
            "Another deployment of this application to {env} is in progress ({active}). Report its outcome first."
        )));
    }
    let row=sqlx::query("SELECT r.provider,r.owner_name,r.repo_name,c.credential_ref FROM repositories r LEFT JOIN connections c ON c.id=r.connection_id AND c.status='active' AND c.provider='github' WHERE r.id=$1::text::uuid")
        .bind(d["repositoryId"].as_str()).fetch_one(&mut *ctx.tx).await?;
    let gh = if row.try_get::<&str, _>("provider")? == "github" {
        let reference=row.try_get::<Option<&str>,_>("credential_ref")?.filter(|s|!s.is_empty()).ok_or_else(||Problem::ApprovalConflict("integration_not_connected","The repository has no active GitHub connection, so the deployment cannot be recorded on GitHub.".into()))?;
        let token = secrets::credential(app, ctx, company, Some(reference), "the API")
            .await?
            .ok_or(Problem::Internal)?;
        let root = repository_url(row.try_get("owner_name")?, row.try_get("repo_name")?).map_err(
            |_| {
                Problem::NotReadyDetail(
                    "GitHub could not list existing deployments right now. Try again shortly."
                        .into(),
                )
            },
        )?;
        Some(github::GitHub {
            client: app.provider_http.as_ref().ok_or(Problem::Unavailable)?,
            root,
            token,
        })
    } else {
        None
    };
    let provider = if gh.is_some() { "github" } else { "none" };
    let approval = bound.map(|(id, _)| id);
    sqlx::query("UPDATE deployments SET status='approved',approval_request_id=$2::text::uuid,promoted_by=$3::text::uuid,provider=$4,started_at=date_trunc('milliseconds',clock_timestamp()) WHERE id=$1::text::uuid")
        .bind(key).bind(approval).bind(&ctx.user).bind(provider).execute(&mut *ctx.tx).await?;
    sqlx::query("INSERT INTO asset_relations(tenant_id,company_id,from_type,from_id,relation,to_type,to_id,origin,created_by) VALUES($1::text::uuid,$2::text::uuid,'artifact',$3::text::uuid,'deployed_as','deployment',$4::text::uuid,'catalog',$5::text::uuid)")
        .bind(&ctx.tenant).bind(company).bind(d["artifactId"].as_str()).bind(key).bind(&ctx.user).execute(&mut *ctx.tx).await?;
    let mut failure = None;
    let (external, url, detail) = if let Some(gh) = gh {
        match gh.record(d).await? {
            Ok(out) => {
                let verb = if out.found {
                    "found (created by an earlier attempt)"
                } else {
                    "created"
                };
                let detail = format!(
                    "GitHub deployment {} {verb} for {}; awaiting a status from the deploying pipeline.",
                    out.id,
                    &revision[..12]
                );
                (Some(out.id), out.url, Some(detail))
            }
            Err(reason) => {
                failure = Some(reason);
                (None, None, None)
            }
        }
    } else {
        (None,None,Some("Recorded in the platform only: the repository is a local git repository, so no external deployment record was created. Report the outcome when the deployment finishes.".into()))
    };
    sqlx::query("UPDATE deployments SET status='in_progress',external_id=$2,external_url=$3,status_detail=coalesce($4,status_detail) WHERE id=$1::text::uuid").bind(key).bind(&external).bind(url).bind(detail).execute(&mut *ctx.tx).await?;
    if let Some(reason) = &failure {
        sqlx::query("SELECT set_config('app.deployment_outcome','refused',true)")
            .execute(&mut *ctx.tx)
            .await?;
        sqlx::query("UPDATE deployments SET status='failed',finished_at=date_trunc('milliseconds',clock_timestamp()),status_detail=$2 WHERE id=$1::text::uuid").bind(key).bind(reason).execute(&mut *ctx.tx).await?;
        sqlx::query("SELECT set_config('app.deployment_outcome','',true)")
            .execute(&mut *ctx.tx)
            .await?;
    }
    let dto = deploy::detail(&mut ctx.tx, key).await?;
    let mut metadata = json!({"applicationId":app_id,"environment":env,"revision":revision,"artifactDigest":d["artifactDigest"],"provider":provider,"externalId":external,"approvalRequestId":approval,"status":dto["status"]});
    let (action, event) = if let Some(reason) = &failure {
        metadata["error"] = json!(reason);
        ("deployment.failed", "DeploymentFailed")
    } else {
        ("deployment.promoted", "DeploymentPromoted")
    };
    let version = dto["version"].as_i64().ok_or(Problem::Internal)? as i32;
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key,kind:"deployment",version}.record(&mut ctx.tx,action,event,metadata,json!({"id":key,"applicationId":app_id,"environment":env,"revision":revision,"status":dto["status"]})).await?;
    Ok(match failure {
        Some(m) => Err(Problem::LifecycleConflict(m)),
        None => Ok(dto),
    })
}
