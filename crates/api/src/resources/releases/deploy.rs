use super::*;
use crate::idempotency::PostKey;
use axum::{extract::Request, http::StatusCode};

pub(super) async fn request(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    create(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
pub(super) async fn patch(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    update(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
pub(super) async fn detail(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let doc: Option<String> = sqlx::query_scalar(include_str!("deployments.sql"))
        .bind(key)
        .bind(true)
        .bind(None::<String>)
        .bind(1_i64)
        .fetch_optional(&mut **tx)
        .await?;
    serde_json::from_str(&doc.ok_or(Problem::Missing)?).map_err(|_| Problem::Internal)
}
async fn prior(tx: &mut Tx, key: &str) -> Result<PgRow, Problem> {
    sqlx::query("SELECT id::text,application_id::text AS application,environment,status,revision,artifact_digest AS digest,
        date_trunc('milliseconds',finished_at)::text AS finished FROM deployments WHERE id=$1::text::uuid")
        .bind(key).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)
}
async fn create(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let key = uuid_param("applicationId", key)?;
    let body = pick::parse(&req, true)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &body,
    )?;
    if let Some((status, dto)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, write::versioned(dto)).into_response());
    }
    let dto = request_deployment(&mut ctx, id, &key, &body).await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, write::versioned(dto)).into_response())
}

pub(super) async fn request_deployment(
    ctx: &mut TenantScope,
    id: &RequestId,
    key: &str,
    body: &Value,
) -> Result<Value, Problem> {
    let row=sqlx::query("SELECT a.company_id::text,coalesce(p.require_verified_staging,false) AS required FROM applications a
        LEFT JOIN application_release_policies p ON p.tenant_id=a.tenant_id AND p.application_id=a.id WHERE a.id=$1::text::uuid")
        .bind(key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let env = body["environment"].as_str().ok_or(Problem::Internal)?;
    let rollback = body["rollsBackDeploymentId"].as_str();
    if env == "production" && rollback.is_none() && row.try_get::<bool, _>("required")? {
        return Err(Problem::StagingRequired);
    }
    let a = if let Some(replaces) = rollback {
        let prev = prior(&mut ctx.tx, replaces).await?;
        if prev.try_get::<&str, _>("application")? != key
            || prev.try_get::<&str, _>("environment")? != env
            || prev.try_get::<&str, _>("status")? != "succeeded"
        {
            return Err(Problem::ResourceConflict(
                "A rollback names the succeeded deployment of this application it replaces, in the same environment.",
            ));
        }
        let later:Option<String>=sqlx::query_scalar("SELECT id::text FROM deployments WHERE application_id=$1::text::uuid AND environment=$2 AND status='succeeded' AND id<>$3::text::uuid AND finished_at>$4::text::timestamptz LIMIT 1")
            .bind(key).bind(env).bind(replaces).bind(prev.try_get::<Option<&str>,_>("finished")?).fetch_optional(&mut *ctx.tx).await?;
        if let Some(later) = later {
            return Err(Problem::LifecycleConflict(format!(
                "Only the deployment live in {env} can be rolled back ({later} succeeded later)."
            )));
        }
        pick::restore(&mut ctx.tx, &prev, body).await?
    } else {
        pick::forward(&mut ctx.tx, key, body).await?
    };
    let deployment:String=sqlx::query_scalar("INSERT INTO deployments (tenant_id,company_id,application_id,environment,repository_id,build_id,artifact_id,revision,artifact_digest,rolls_back_deployment_id,restores_deployment_id,requested_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::uuid,$6::text::uuid,$7::text::uuid,$8,$9,$10::text::uuid,$11::text::uuid,$12::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(row.try_get::<&str,_>("company_id")?).bind(key).bind(env).bind(&a.repository).bind(&a.build).bind(&a.artifact).bind(&a.revision).bind(&a.digest)
        .bind(rollback).bind(&a.restored).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
    let dto = detail(&mut ctx.tx, &deployment).await?;
    let metadata = json!({"applicationId":key,"environment":env,"revision":a.revision,"artifactDigest":a.digest,"rollsBackDeploymentId":dto["rollsBackDeploymentId"],
        "restoresDeploymentId":a.restored,"buildId":a.build,"artifactId":a.artifact,"repositoryId":a.repository});
    audit(
        &mut ctx.tx,
        &Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: &deployment,
            kind: "deployment",
            version: 1,
        },
        None,
        "deployment.requested",
        "DeploymentRequested",
        metadata,
    )
    .await?;
    Ok(dto)
}
async fn update(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let key = uuid_param("deploymentId", key)?;
    let expected = write::expected(req.headers())?;
    let body = pick::parse(&req, false)?;
    lock(&mut ctx.tx, &key).await?;
    let old = detail(&mut ctx.tx, &key).await?;
    if old["version"].as_i64() != Some(expected) {
        return Err(Problem::PreconditionFailed(
            "If-Match does not match the current version.",
            None,
        ));
    }
    let status = old["status"].as_str().ok_or(Problem::Internal)?;
    if status != "requested" {
        return Err(Problem::LifecycleConflict(format!(
            "This deployment is {status}; only a requested deployment can change its artifact."
        )));
    }
    if !old["stagingDeploymentId"].is_null() {
        return Err(Problem::ResourceConflict(
            "This deployment promotes the exact artifact verified in staging, so its artifact cannot change. Promote another verified staging deployment instead.",
        ));
    }
    let a = if let Some(replaces) = old["rollsBackDeploymentId"].as_str() {
        if !body["artifactId"].is_null() {
            return Err(Problem::InvalidInput(
                "A rollback restores an earlier deployment (restoresDeploymentId), not an artifact.",
                json!([issue(
                    "artifactId",
                    "A rollback is re-pointed with restoresDeploymentId."
                )]),
            ));
        }
        let prev = prior(&mut ctx.tx, replaces).await?;
        let status: &str = prev.try_get("status")?;
        if status != "succeeded" || prev.try_get::<Option<&str>, _>("finished")?.is_none() {
            return Err(Problem::LifecycleConflict(format!(
                "The deployment this rollback was meant to replace is {status}, so the rollback no longer applies. Request a new one from what is live now."
            )));
        }
        pick::restore(&mut ctx.tx, &prev, &body).await?
    } else {
        if !body["restoresDeploymentId"].is_null() {
            return Err(Problem::InvalidInput(
                "Only a rollback restores an earlier deployment.",
                json!([issue(
                    "restoresDeploymentId",
                    "This deployment is not a rollback."
                )]),
            ));
        }
        pick::forward(
            &mut ctx.tx,
            old["applicationId"].as_str().ok_or(Problem::Internal)?,
            &body,
        )
        .await?
    };
    let version:i32=sqlx::query_scalar("UPDATE deployments SET revision=$2,artifact_digest=$3,build_id=$4::text::uuid,artifact_id=$5::text::uuid,repository_id=$6::text::uuid,restores_deployment_id=coalesce($7::text::uuid,restores_deployment_id)
        WHERE id=$1::text::uuid RETURNING version").bind(&key).bind(&a.revision).bind(&a.digest).bind(&a.build).bind(&a.artifact).bind(&a.repository).bind(&a.restored).fetch_one(&mut *ctx.tx).await?;
    let from = json!({"revision":old["revision"],"artifactDigest":old["artifactDigest"],"buildId":old["buildId"],"artifactId":old["artifactId"],"restoresDeploymentId":old["restoresDeploymentId"]});
    audit(
        &mut ctx.tx,
        &Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: &key,
            kind: "deployment",
            version,
        },
        None,
        "deployment.updated",
        "DeploymentUpdated",
        json!({"from":from,"to":a.fields()}),
    )
    .await?;
    let dto = detail(&mut ctx.tx, &key).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}
pub(super) async fn lock(tx: &mut Tx, key: &str) -> Result<(), Problem> {
    sqlx::query("SELECT 1 FROM deployments WHERE id=$1::text::uuid FOR UPDATE NOWAIT")
        .bind(key)
        .fetch_optional(&mut **tx)
        .await
        .map_err(lock_error)?
        .ok_or(Problem::Missing)?;
    Ok(())
}
pub(super) fn lock_error(e: sqlx::Error) -> Problem {
    if e.as_database_error().and_then(|d| d.code()).as_deref() == Some("55P03") {
        Problem::ResourceConflict(
            "Another change to this deployment is in progress. Try again shortly.",
        )
    } else {
        e.into()
    }
}
