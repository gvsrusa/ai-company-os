use super::*;

pub(in crate::resources::releases) fn post(rollback: bool) -> MethodRouter<App> {
    axum::routing::post(
        move |State(app): State<App>,
              Extension(id): Extension<RequestId>,
              Path((key, check)): Path<(String, String)>,
              req: Request| async move {
            respond(&app, &id, &key, &check, req, rollback)
                .await
                .unwrap_or_else(|p| p.response(&id))
        },
    )
}

async fn respond(
    app: &App,
    id: &RequestId,
    key: &str,
    check: &str,
    req: Request,
    rollback: bool,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "signal.write").await?;
    let key = uuid_param("deploymentId", key)?;
    let check = uuid_param("checkId", check)?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    let field = if rollback {
        "targetDeploymentId"
    } else {
        "taskId"
    };
    let subject = uuid(field, obj.get(field), &mut errors);
    let note = obj
        .get("note")
        .and_then(|v| input::text(Some(v), "note", 1, 2000, &mut errors));
    input::check_keys(obj, &[field, "note"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let subject = subject.ok_or(Problem::Internal)?;
    if rollback {
        if !aicos_authz::can(&ctx.role, "catalog.write") {
            return Err(Problem::ForbiddenDetail(
                "Requesting a deployment needs catalog.write.",
            ));
        }
        deploy::lock(&mut ctx.tx, &key).await?;
    }
    let d = deploy::detail(&mut ctx.tx, &key).await?;
    let checks = verification::checks(&mut ctx.tx, &key).await?;
    let selected = checks
        .iter()
        .find(|c| c["id"] == check)
        .ok_or(Problem::Missing)?;
    let status = d["status"].as_str().ok_or(Problem::Internal)?;
    if status != "succeeded" {
        return Err(Problem::LifecycleConflict(format!(
            "This deployment is {status}; only a live deployment's failed check is recovered."
        )));
    }
    let summary = verification::summary(status, &checks);
    if summary["status"] != "failed" || summary["checkId"] != check {
        return Err(Problem::ResourceConflict(
            if selected["outcome"] == "failed" {
                "This check no longer decides the deployment (a later or correcting check does); answer the deciding one."
            } else {
                "Only a failed post-release check is answered with a remediation task or a rollback."
            },
        ));
    }
    let (task, created, action, kind, mut data) = if rollback {
        let candidates = verification::rollback_targets(&mut ctx.tx, &key).await?;
        let target=candidates["items"].as_array().and_then(|v|v.iter().find(|i|i["deploymentId"]==subject))
            .ok_or_else(||invalid("targetDeploymentId is not an earlier release of this application that went live in this environment with another revision or artifact.",field))?;
        let open:Option<String>=sqlx::query_scalar("SELECT b.id::text FROM deployment_check_responses r JOIN deployments b ON b.id=r.rollback_deployment_id
            WHERE r.verification_id=$1::text::uuid AND b.status IN ('requested','approved','in_progress','succeeded') LIMIT 1")
            .bind(&check).fetch_optional(&mut *ctx.tx).await?;
        if let Some(open) = open {
            return Err(Problem::LifecycleConflict(format!(
                "A rollback from this check is already requested ({open})."
            )));
        }
        let body = json!({"environment":d["environment"],"revision":target["revision"],"artifactDigest":target["artifactDigest"],
            "rollsBackDeploymentId":key,"restoresDeploymentId":subject});
        let new = deploy::request_deployment(
            &mut ctx,
            id,
            d["applicationId"].as_str().ok_or(Problem::Internal)?,
            &body,
        )
        .await?;
        let created = new["id"].as_str().ok_or(Problem::Internal)?.to_owned();
        let meta = json!({"rollbackDeploymentId":created,"targetDeploymentId":subject,"revision":target["revision"],"artifactDigest":target["artifactDigest"]});
        (
            None,
            Some(created),
            "deployment.check_rollback_requested",
            "rollback",
            meta,
        )
    } else {
        let task=sqlx::query("SELECT id::text,state FROM tasks WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
            .bind(subject).bind(d["companyId"].as_str()).fetch_optional(&mut *ctx.tx).await?.ok_or_else(||invalid("taskId is not a task of this company.",field))?;
        if task.try_get::<&str, _>("state")? == "cancelled" {
            return Err(Problem::ResourceConflict(
                "The task is cancelled; link an open task.",
            ));
        }
        let task: String = task.try_get("id")?;
        let meta = json!({"taskId":task});
        (
            Some(task),
            None,
            "deployment.check_remediation_linked",
            "remediation_task",
            meta,
        )
    };
    let response:String=sqlx::query_scalar("INSERT INTO deployment_check_responses(tenant_id,company_id,deployment_id,verification_id,kind,task_id,rollback_deployment_id,note,responded_by)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid,$7::text::uuid,$8,$9::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(d["companyId"].as_str()).bind(&key).bind(&check).bind(kind).bind(task).bind(created).bind(note).bind(&ctx.user)
        .fetch_one(&mut *ctx.tx).await.map_err(|e| match e.as_database_error(){
            Some(db) if db.is_unique_violation()=>Problem::ResourceConflict("That recovery action is already recorded on this check."),
            Some(db) if db.is_check_violation() && db.message().contains("open rollback already")=>Problem::ResourceConflict("A rollback from this check is already requested."),
            Some(db) if db.is_check_violation() && db.message().contains("open task")=>Problem::ResourceConflict("The task is cancelled."),
            Some(db) if db.is_check_violation()=>invalid("The recovery action does not fit this check.",field),
            _=>e.into()
        })?;
    data["responseId"] = json!(response);
    data["checkId"] = json!(check);
    data["kind"] = json!(kind);
    let result = record(&mut ctx, id, &d, action, "DeploymentCheckResponded", data).await?;
    ctx.tx.commit().await?;
    Ok(result)
}
