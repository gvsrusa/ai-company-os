use super::*;
const ATTACHMENT_FIXED: &str = "This task has already run, so its repository and design brief are fixed. Create a new task for different context.";
pub(super) async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    edit(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
fn different(data: &Value, old: &Value, key: &str) -> bool {
    data.get(key)
        .is_some_and(|value| match (value.as_str(), old[key].as_str()) {
            (Some(a), Some(b)) => !a.eq_ignore_ascii_case(b),
            _ => value != &old[key],
        })
}
async fn attachments(tx: &mut Tx, key: &str, old: &Value, data: &Value) -> Result<(), Problem> {
    let repo = different(data, old, "repositoryId");
    let brief = different(data, old, "designBriefId");
    if !repo && !brief {
        return Ok(());
    }
    let has_run: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM agent_runs WHERE task_id=$1::text::uuid)")
            .bind(key)
            .fetch_one(&mut **tx)
            .await?;
    if has_run {
        let errors = [("repositoryId", repo), ("designBriefId", brief)]
            .into_iter()
            .filter(|(_, changed)| *changed)
            .map(|(field, _)| issue(field, ATTACHMENT_FIXED))
            .collect();
        return Err(Problem::ConflictFields(
            ATTACHMENT_FIXED.into(),
            Value::Array(errors),
        ));
    }
    let project = old["projectId"].as_str().ok_or(Problem::Internal)?;
    if repo
        && let Some(repo) = data["repositoryId"].as_str()
        && owner(tx, repo).await?.as_deref() != Some(project)
    {
        return Err(Problem::MissingFields(
            "The repository was not found in this task’s project.",
            json!([issue("repositoryId", "Not a repository of this project.")]),
        ));
    }
    if brief && let Some(brief) = data["designBriefId"].as_str() {
        let found:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM design_briefs WHERE id=$1::text::uuid AND project_id=$2::text::uuid)")
            .bind(brief).bind(project).fetch_one(&mut **tx).await?;
        if !found {
            return Err(Problem::MissingFields(
                "The design brief was not found in this task’s project.",
                json!([issue(
                    "designBriefId",
                    "Not a design brief of this project."
                )]),
            ));
        }
    }
    Ok(())
}
async fn edit(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param("taskId", key)?;
    let expected = write::expected(req.headers())?;
    let data = fields::parse(&req, false)?;
    let old = view(&mut ctx.tx, &key, true).await?;
    let version = old["version"].as_i64().ok_or(Problem::Internal)?;
    if expected != version {
        return Err(Problem::PreconditionFailed(
            "The task changed since you loaded it. Reload and retry.",
            Some(version as i32),
        ));
    }
    if let Some(state @ ("accepted" | "cancelled")) = old["state"].as_str() {
        return Err(Problem::LifecycleConflict(format!(
            "The task is {state}; it can no longer be edited."
        )));
    }
    attachments(&mut ctx.tx, &key, &old, &data).await?;
    let reassigned = different(&data, &old, "reviewerUserId");
    if reassigned {
        reviewer(&mut ctx, data["reviewerUserId"].as_str()).await?;
        if old["reviewerUserId"]
            .as_str()
            .is_some_and(|previous| previous != ctx.user)
            && !privileged(&ctx.role)
        {
            return Err(Problem::ForbiddenDetail(
                "Only the current reviewer or an owner/admin can change the reviewer.",
            ));
        }
    }
    let mut changed = Vec::new();
    for (field, column) in [
        ("repositoryId", "repository_id"),
        ("designBriefId", "design_brief_id"),
        ("title", "title"),
        ("description", "description"),
        ("acceptanceCriteria", "acceptance_criteria"),
        ("reviewerUserId", "reviewer_user_id"),
    ] {
        let attachment = matches!(field, "repositoryId" | "designBriefId");
        if data.get(field).is_some() && (!attachment || different(&data, &old, field)) {
            changed.push(column);
        }
    }
    if changed.is_empty() {
        ctx.tx.commit().await?;
        return write::response(StatusCode::OK, old);
    }
    let dto = persist(&mut ctx, id, &key, &data, &changed, expected, None).await?;
    if reassigned {
        let event = json!({"taskId":key,"version":dto["version"],"state":dto["state"],"fromReviewerUserId":old["reviewerUserId"],"reviewerUserId":dto["reviewerUserId"],"correlationId":id.0,"actorId":ctx.user});
        sqlx::query("INSERT INTO outbox_events(tenant_id,event_type,aggregate_type,aggregate_id,aggregate_version,payload)
        VALUES ($1::text::uuid,'TaskReviewerChanged','task',$2::text::uuid,1,$3::text::jsonb)").bind(&ctx.tenant).bind(&key).bind(event.to_string()).execute(&mut *ctx.tx).await?;
    }
    ctx.tx.commit().await?;
    write::response(StatusCode::OK, dto)
}

async fn persist(
    ctx: &mut TenantScope,
    id: &RequestId,
    key: &str,
    data: &Value,
    changed: &[&str],
    expected: i64,
    draft: Option<&str>,
) -> Result<Value, Problem> {
    sqlx::query("UPDATE tasks SET title=coalesce(p->>'title',title),description=coalesce(p->>'description',description),acceptance_criteria=coalesce(p->'acceptanceCriteria',acceptance_criteria),
        reviewer_user_id=CASE WHEN p ? 'reviewerUserId' THEN (p->>'reviewerUserId')::uuid ELSE reviewer_user_id END,
        repository_id=CASE WHEN p ? 'repositoryId' THEN (p->>'repositoryId')::uuid ELSE repository_id END,
        design_brief_id=CASE WHEN p ? 'designBriefId' THEN (p->>'designBriefId')::uuid ELSE design_brief_id END FROM (VALUES($2::text::jsonb)) b(p) WHERE id=$1::text::uuid")
        .bind(key).bind(data.to_string()).execute(&mut *ctx.tx).await?;
    let dto = view(&mut ctx.tx, key, false).await?;
    let mut metadata = json!({"changed":changed,"reviewerUserId":dto["reviewerUserId"],"repositoryId":dto["repositoryId"],"designBriefId":dto["designBriefId"],"fromVersion":expected,"toVersion":dto["version"]});
    if let Some(draft) = draft {
        metadata["draftId"] = json!(draft);
    }
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key,
        kind: "task",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "task.updated",
        "TaskUpdated",
        metadata,
        json!({"taskId":key,"version":dto["version"]}),
    )
    .await?;
    Ok(dto)
}

pub(in crate::resources) async fn attach_for_plan(
    ctx: &mut TenantScope,
    id: &RequestId,
    task: &str,
    repository: &str,
    draft: &str,
) -> Result<(), Problem> {
    let old = view(&mut ctx.tx, task, false).await?;
    let data = json!({"repositoryId":repository});
    if different(&data, &old, "repositoryId") {
        attachments(&mut ctx.tx, task, &old, &data).await?;
        persist(
            ctx,
            id,
            task,
            &data,
            &["repositoryId"],
            old["version"].as_i64().ok_or(Problem::Internal)?,
            Some(draft),
        )
        .await?;
    }
    Ok(())
}
