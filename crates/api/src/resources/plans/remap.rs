use super::*;
use crate::tenants::{issue, type_name};
use axum::extract::Request;
use std::collections::HashSet;

fn fields(req: &Request) -> Result<(&str, &str, Vec<&str>), Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let predecessor = uuid("predecessorId", obj.get("predecessorId"), &mut errors);
    let successor = uuid("successorId", obj.get("successorId"), &mut errors);
    let keys = obj.get("taskKeys");
    let mut parsed = Vec::new();
    if let Some(items) = keys.and_then(Value::as_array) {
        for (i, v) in items.iter().enumerate() {
            if let Some(k) = task_key(&format!("taskKeys.{i}"), Some(v), &mut errors) {
                parsed.push(k);
            }
        }
        if items.is_empty() {
            errors.push(issue(
                "taskKeys",
                "Too small: expected array to have >=1 items",
            ));
        }
        if items.len() > 30 {
            errors.push(issue(
                "taskKeys",
                "Too big: expected array to have <=30 items",
            ));
        }
        if parsed.len() == items.len() && parsed.iter().collect::<HashSet<_>>().len() != items.len()
        {
            errors.push(issue("taskKeys", "each task may appear once"));
        }
    } else {
        errors.push(issue(
            "taskKeys",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(keys)
            ),
        ));
    }
    input::check_keys(
        obj,
        &["predecessorId", "successorId", "taskKeys"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok((
        predecessor.ok_or(Problem::Internal)?,
        successor.ok_or(Problem::Internal)?,
        parsed,
    ))
}

pub(super) async fn remap(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    change_mapping(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn change_mapping(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param("draftId", key)?;
    let expected = write::expected(req.headers())?;
    let (pred, succ, tasks) = fields(&req)?;
    let d = locked(&mut ctx.tx, &key).await?;
    check_version(&d, expected)?;
    let status: &str = d.try_get("status")?;
    if status != "ready" {
        return Err(Problem::LifecycleConflict(format!(
            "Only a ready plan draft can be edited; this one is {status}."
        )));
    }
    let pred_key:String=sqlx::query_scalar("SELECT key FROM plan_draft_requirements WHERE draft_id=$1::text::uuid AND requirement_id::text=$2")
        .bind(&key).bind(pred).fetch_optional(&mut *ctx.tx).await?.ok_or_else(||Problem::ValidationDetail(
            "Only a requirement this plan was drafted against can be replaced in it.".into(),json!([issue("predecessorId","not a requirement of this plan")])
        ))?;
    let row=sqlx::query("SELECT id::text,key,statement,version,status FROM requirements WHERE id=$1::text::uuid AND replaces_id=$2::text::uuid AND project_id=$3::text::uuid FOR SHARE")
        .bind(succ).bind(pred).bind(d.try_get::<&str,_>("project_id")?).fetch_optional(&mut *ctx.tx).await?;
    let project: &str = d.try_get("project_name")?;
    let s = row.ok_or_else(|| {
        Problem::PlanConflict(
            "plan_requirement_unavailable",
            format!("The requirement named is not the one that replaced {pred_key} in {project}."),
        )
    })?;
    let next: &str = s.try_get("id")?;
    let next_key: &str = s.try_get("key")?;
    let status: &str = s.try_get("status")?;
    if status != "agreed" {
        return Err(Problem::PlanConflict(
            "plan_requirement_unavailable",
            format!(
                "{next_key}, which replaced {pred_key}, is {status}; it must be agreed before tasks are mapped to it."
            ),
        ));
    }
    let rows:Vec<(String,Vec<String>)>=sqlx::query_as("SELECT key,requirement_ids::text[] FROM plan_draft_tasks WHERE draft_id=$1::text::uuid AND key=ANY($2::text[])")
        .bind(&key).bind(&tasks).fetch_all(&mut *ctx.tx).await?;
    let by_key: HashMap<_, _> = rows.into_iter().collect();
    let mut updates = Vec::new();
    for task in &tasks {
        let current = by_key.get(*task).ok_or_else(|| {
            Problem::ValidationDetail(
                format!("The draft has no task {task}."),
                json!([issue("taskKeys", &format!("unknown key {task}"))]),
            )
        })?;
        if !current.iter().any(|r| r == pred) {
            return Err(Problem::ValidationDetail(
                format!(
                    "Task {task} does not map to {pred_key}; only tasks that do can move to {next_key}."
                ),
                json!([issue(
                    "taskKeys",
                    &format!("{task} does not map to {pred_key}")
                )]),
            ));
        }
        let mut seen = HashSet::new();
        let mapped = current
            .iter()
            .map(|r| if r == pred { next } else { r.as_str() })
            .filter(|r| seen.insert(*r))
            .collect::<Vec<_>>();
        updates.push((task, mapped));
    }
    let version: i32 = s.try_get("version")?;
    let amendment:String=sqlx::query_scalar("INSERT INTO plan_draft_requirement_amendments(tenant_id,company_id,draft_id,draft_version,predecessor_id,successor_id,successor_key,successor_version,successor_statement,task_keys,created_by)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::uuid,$6::text::uuid,$7,$8,$9,$10,$11::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(d.try_get::<&str,_>("company_id")?).bind(&key).bind(d.try_get::<i32,_>("version")?).bind(pred).bind(next).bind(next_key).bind(version)
        .bind(s.try_get::<&str,_>("statement")?).bind(&tasks).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
    for (task, mapped) in updates {
        sqlx::query("UPDATE plan_draft_tasks SET requirement_ids=$3::text[]::uuid[] WHERE draft_id=$1::text::uuid AND key=$2")
            .bind(&key).bind(task).bind(mapped).execute(&mut *ctx.tx).await?;
    }
    sqlx::query("UPDATE plan_drafts SET updated_by=$2::text::uuid WHERE id=$1::text::uuid")
        .bind(&key)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
    change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"plan_draft",version:1}.record(&mut ctx.tx,"plan_draft.requirement_remapped","PlanDraftRequirementRemapped",
        json!({"amendmentId":amendment,"predecessorId":pred,"successorId":next,"successorVersion":version,"taskKeys":tasks,"fromVersion":expected}),
        json!({"draftId":key,"objectiveId":d.try_get::<&str,_>("objective_id")?,"predecessorId":pred,"successorId":next})).await?;
    let dto = full(&mut ctx.tx, &key).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}
