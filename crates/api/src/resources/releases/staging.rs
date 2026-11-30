use super::*;
use crate::{idempotency::PostKey, request::JsonBody};
use axum::{extract::Request, http::StatusCode};
pub(super) async fn promote(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    request(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn request(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let key = uuid_param("deploymentId", key)?;
    if req
        .extensions()
        .get::<JsonBody>()
        .is_some_and(|b| !b.0.is_null())
    {
        let fields = input::object(&req)?;
        let mut errors = vec![];
        input::check_keys(fields, &[], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
    }
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &json!({}),
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, write::versioned(body)).into_response());
    }
    let staging = deploy::detail(&mut ctx.tx, &key).await?;
    let environment = staging["environment"].as_str().ok_or(Problem::Internal)?;
    if environment != "staging" {
        return Err(Problem::LifecycleConflict(format!(
            "This deployment is to {environment}; only a verified staging deployment is promoted to production this way."
        )));
    }
    // The database takes the same transaction lock as verification, corrections and link withdrawals.
    let check = sqlx::query(
        "SELECT check_id::text,problem FROM staging_verified_check($1::text::uuid,true)",
    )
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let (check_id, problem) = match &check {
        Some(r) => (
            r.try_get::<Option<&str>, _>("check_id")?,
            r.try_get::<Option<&str>, _>("problem")?,
        ),
        None => (None, Some("The staging deployment is not visible.")),
    };
    let check_id = match (check_id, problem) {
        (Some(check), None) => check,
        (_, reason) => {
            return Err(Problem::StagingStale(format!(
                "This staging deployment is not verified evidence: {}",
                reason.unwrap_or("no deciding check.")
            )));
        }
    };
    let open=sqlx::query("SELECT id::text,staging_check_id::text FROM deployments WHERE staging_deployment_id=$1::text::uuid AND environment='production' AND status='requested' ORDER BY created_at DESC LIMIT 1 FOR UPDATE NOWAIT")
        .bind(&key).fetch_optional(&mut *ctx.tx).await.map_err(deploy::lock_error)?;
    let (status, production) = if let Some(row) = open {
        let target: String = row.try_get("id")?;
        let previous = row.try_get::<Option<&str>, _>("staging_check_id")?;
        if previous != Some(check_id) {
            let version=sqlx::query_scalar("UPDATE deployments SET staging_check_id=$2::text::uuid WHERE id=$1::text::uuid RETURNING version").bind(&target).bind(check_id).fetch_one(&mut *ctx.tx).await?;
            audit(&mut ctx.tx,&Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&target,kind:"deployment",version},None,
                "deployment.staging_evidence_rebound","DeploymentStagingEvidenceRebound",json!({"applicationId":staging["applicationId"],"stagingDeploymentId":key,"fromCheckId":previous,"toCheckId":check_id})).await?;
        }
        (StatusCode::OK, target)
    } else {
        let target:String=sqlx::query_scalar("INSERT INTO deployments (tenant_id,company_id,application_id,environment,repository_id,build_id,artifact_id,revision,artifact_digest,staging_deployment_id,staging_check_id,requested_by)
            SELECT tenant_id,company_id,application_id,'production',repository_id,build_id,artifact_id,revision,artifact_digest,id,$2::text::uuid,$3::text::uuid FROM deployments WHERE id=$1::text::uuid RETURNING id::text")
            .bind(&key).bind(check_id).bind(&ctx.user).fetch_one(&mut *ctx.tx).await.map_err(|e|if e.as_database_error().is_some_and(|d|d.is_check_violation()){
                Problem::ResourceConflict("The staging deployment’s artifact can no longer be deployed (its build is not a succeeded build of this application).")
            }else{e.into()})?;
        audit(&mut ctx.tx,&Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&target,kind:"deployment",version:1},None,"deployment.requested","DeploymentRequested",
            json!({"applicationId":staging["applicationId"],"environment":"production","revision":staging["revision"],"artifactDigest":staging["artifactDigest"],"rollsBackDeploymentId":null,
                "restoresDeploymentId":null,"stagingDeploymentId":key,"stagingCheckId":check_id})).await?;
        (StatusCode::CREATED, target)
    };
    let body = deploy::detail(&mut ctx.tx, &production).await?;
    idem.store_status(&mut ctx.tx, status, &body).await?;
    ctx.tx.commit().await?;
    Ok((status, write::versioned(body)).into_response())
}
