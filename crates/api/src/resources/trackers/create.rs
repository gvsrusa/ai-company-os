use super::{
    provider::{self, Issue},
    *,
};
use crate::{
    idempotency::PostKey,
    tenants::{issue, type_name},
};
use axum::http::StatusCode;
use reqwest::Method;

fn fields(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let repository = integration_input::uuid("repositoryId", obj.get("repositoryId"), &mut errors);
    let create = obj.get("createIssue").and_then(Value::as_bool);
    if create.is_none() {
        errors.push(issue(
            "createIssue",
            &format!(
                "Invalid input: expected boolean, received {}",
                type_name(obj.get("createIssue"))
            ),
        ));
    }
    let mut number = None;
    if obj.contains_key("issueNumber") {
        number = input::positive_integer(obj.get("issueNumber"), "issueNumber", &mut errors);
        if number.is_some_and(|n| n > i32::MAX.into()) {
            errors.push(issue(
                "issueNumber",
                "Too big: expected number to be <=2147483647",
            ));
        }
    }
    let default = json!("manual");
    let policy = obj.get("conflictPolicy").unwrap_or(&default);
    input::choice(
        "conflictPolicy",
        Some(policy),
        &["platform_wins", "tracker_wins", "manual"],
        &mut errors,
    );
    input::check_keys(
        obj,
        &[
            "repositoryId",
            "createIssue",
            "issueNumber",
            "conflictPolicy",
        ],
        &mut errors,
    );
    if errors.is_empty() && create == Some(number.is_some()) {
        errors.push(issue(
            "issueNumber",
            "give issueNumber exactly when createIssue is false",
        ));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let mut data = json!({"repositoryId":repository,"createIssue":create,"conflictPolicy":policy});
    if let Some(n) = number {
        data["issueNumber"] = json!(n);
    }
    Ok(data)
}

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    req: Request,
) -> Response {
    create(&app, &id, &task, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn create(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let task = uuid_param("taskId", key)?;
    let data = fields(&req)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((status, dto)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(dto)).into_response());
    }
    let row=sqlx::query("SELECT company_id::text,title,description,source,version, EXISTS(SELECT 1 FROM tracker_links l WHERE l.task_id=t.id) AS linked FROM tasks t WHERE t.id=$1::text::uuid").bind(&task).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    if row.try_get::<bool, _>("linked")? {
        return Err(Problem::ResourceConflict(
            "The task is already linked to an issue.",
        ));
    }
    let repository = data["repositoryId"].as_str().ok_or(Problem::Internal)?;
    let company: &str = row.try_get("company_id")?;
    let repo = provider::repository(&mut ctx.tx, repository, company).await?;
    let tracker = repo.tracker(app, &mut ctx, company).await?;
    ctx.tx.commit().await?;
    let created = data["createIssue"] == true;
    let (issue, version) = if created {
        let title: &str = row.try_get("title")?;
        let description: &str = row.try_get("description")?;
        let source: &str = row.try_get("source")?;
        let body =
            json!({"title":title,"body":description,"labels":[format!("aicos:source:{source}")]});
        (
            tracker.issue(Method::POST, None, Some(&body)).await,
            Some(row.try_get::<i32, _>("version")?),
        )
    } else {
        (
            tracker
                .issue(
                    Method::GET,
                    data["issueNumber"].as_i64().map(|n| n as i32),
                    None,
                )
                .await,
            None,
        )
    };
    let issue = issue.map_err(|e| tracker.problem(e))?;
    let change = change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &task,
        kind: "task",
        version: 1,
    };
    let result=async{
        let mut tx=change.transaction(&app.db).await?;
        if let Some((status,dto))=idem.replay(&mut tx).await?{
            tx.commit().await?;
            return Ok((status,dto));
        }
        let company:String=sqlx::query_scalar("SELECT company_id::text FROM tasks WHERE id=$1::text::uuid").bind(&task).fetch_optional(&mut *tx).await?.ok_or(Problem::Missing)?;
        provider::repository(&mut tx,repository,&company).await?;
        if !issue.url.strip_prefix("https://github.com/").is_some_and(|s|!s.is_empty() && !s.chars().any(input::js_whitespace)) || issue.url.encode_utf16().count()>500 {
            return Err(Problem::ResourceConflict("The tracker answered with an issue URL outside https://github.com; only github.com repositories can be linked."));
        }
        let policy=data["conflictPolicy"].as_str().ok_or(Problem::Internal)?;
        let link_id:String=sqlx::query_scalar("INSERT INTO tracker_links(tenant_id,company_id,task_id,provider,repository_id,issue_number,issue_url,conflict_policy,last_synced_at,last_sync_status,external_updated_at,local_version_synced,created_by)
            VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,'github_issues',$4::text::uuid,$5,$6,$7,CASE WHEN $8 THEN date_trunc('milliseconds',clock_timestamp()) END,CASE WHEN $8 THEN 'pushed' END,$9::text::timestamptz,$10,$11::text::uuid) RETURNING id::text")
            .bind(&ctx.tenant).bind(&company).bind(&task).bind(repository).bind(issue.number).bind(&issue.url).bind(policy).bind(created).bind(created.then_some(&issue.updated_at)).bind(version).bind(&ctx.user)
            .fetch_one(&mut *tx).await.map_err(|e|if e.as_database_error().is_some_and(|d|d.is_unique_violation()){Problem::ResourceConflict("The task or the issue is already linked.")}else{e.into()})?;
        let meta=json!({"linkId":link_id,"provider":"github_issues","repositoryId":repository,"issueNumber":issue.number,"issueCreated":created,"conflictPolicy":policy});
        audit(&mut tx,&change,"tracker_link.created","TrackerLinkCreated",meta).await?;
        let dto=link(&mut tx,&task).await?;
        idem.store(&mut tx,&dto).await?;
        tx.commit().await?;
        Ok((StatusCode::CREATED,dto))
    }.await;
    let orphan_reason = match &result {
        Err(e) => Some(e.description().1),
        Ok((_, dto)) if dto["issueNumber"] != issue.number => Some("conflict"),
        _ => None,
    };
    if created && let Some(reason) = orphan_reason {
        let _ = orphan(app, &change, &ctx.role, repository, &issue, reason).await;
    }
    result.map(|(status, dto)| (status, Entity(dto)).into_response())
}

async fn orphan(
    app: &App,
    change: &change::Change<'_>,
    role: &str,
    repository: &str,
    issue: &Issue,
    reason: &str,
) -> Result<(), Problem> {
    let close=async{
        let mut ctx=TenantScope{tx:change.transaction(&app.db).await?,tenant:change.tenant.into(),user:change.user.into(),role:role.into()};
        let company:String=sqlx::query_scalar("SELECT company_id::text FROM tasks WHERE id=$1::text::uuid").bind(change.key).fetch_one(&mut *ctx.tx).await?;
        let repo=provider::repository(&mut ctx.tx,repository,&company).await?;
        let tracker=repo.tracker(app,&mut ctx,&company).await?;
        ctx.tx.commit().await?;
        let body=json!({"title":issue.title,"body":issue.body,"labels":issue.labels,"state":"closed","state_reason":"not_planned"});
        tracker.issue(Method::PATCH,Some(issue.number),Some(&body)).await.map_err(|e|tracker.problem(e))
    }.await;
    let mut tx = change.transaction(&app.db).await?;
    audit(&mut tx,change,"tracker_link.orphaned_issue","TrackerIssueOrphaned",json!({"repositoryId":repository,"issueNumber":issue.number,"issueUrl":issue.url,"closed":close.is_ok(),"reason":reason})).await?;
    tx.commit().await?;
    Ok(())
}
