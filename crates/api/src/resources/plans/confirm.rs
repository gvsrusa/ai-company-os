use super::*;
use crate::tenants::issue;
use axum::extract::Request;

pub(super) async fn confirm(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    record(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
fn versions(req: &Request) -> Result<(i64, i64), Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let from = input::positive_integer(
        obj.get("fromObjectiveVersion"),
        "fromObjectiveVersion",
        &mut errors,
    );
    let to = input::positive_integer(
        obj.get("toObjectiveVersion"),
        "toObjectiveVersion",
        &mut errors,
    );
    input::check_keys(
        obj,
        &["fromObjectiveVersion", "toObjectiveVersion"],
        &mut errors,
    );
    if let (Some(from), Some(to)) = (from, to)
        && to <= from
    {
        errors.push(issue(
            "toObjectiveVersion",
            "toObjectiveVersion must be newer than fromObjectiveVersion",
        ));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok((from.ok_or(Problem::Internal)?, to.ok_or(Problem::Internal)?))
}

async fn record(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param("draftId", key)?;
    let expected = write::expected(req.headers())?;
    let (from, to) = versions(&req)?;
    let d = locked(&mut ctx.tx, &key).await?;
    check_version(&d, expected)?;
    let status: &str = d.try_get("status")?;
    if status != "ready" {
        return Err(Problem::LifecycleConflict(format!(
            "Only a ready plan draft can be confirmed against its objective; this one is {status}."
        )));
    }
    let objective: &str = d.try_get("objective_id")?;
    let (version, status, title, description): (i32, String, String, String) = sqlx::query_as(
        "SELECT version,status,title,description FROM objectives WHERE id=$1::text::uuid FOR SHARE",
    )
    .bind(objective)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let serves:i32=sqlx::query_scalar("SELECT coalesce(max(to_objective_version),$2) FROM plan_draft_objective_confirmations WHERE draft_id=$1::text::uuid")
        .bind(&key).bind(d.try_get::<i32,_>("objective_version")?).fetch_one(&mut *ctx.tx).await?;
    if from != i64::from(serves) {
        return Err(Problem::PlanVersionChanged(
            format!(
                "This plan's objective revision was confirmed since you opened it (it serves version {serves} now). Reload and review again; nothing was confirmed."
            ),
            None,
        ));
    }
    if to != i64::from(version) {
        return Err(Problem::PlanVersionChanged(
            format!(
                "The objective changed again since you compared it (version {to}, now {version}). Reload and review the latest change; nothing was confirmed."
            ),
            None,
        ));
    }
    if matches!(status.as_str(), "achieved" | "abandoned") {
        return Err(Problem::PlanConflict(
            "plan_scope_unavailable",
            format!("The objective is {status}; its plan can no longer be confirmed or applied."),
        ));
    }
    let (linked, status): (Option<String>, String) = sqlx::query_as(
        "SELECT objective_id::text,status FROM projects WHERE id=$1::text::uuid FOR SHARE",
    )
    .bind(d.try_get::<&str, _>("project_id")?)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if linked.as_deref() != Some(objective) || status == "archived" {
        let reason = if status == "archived" {
            "archived"
        } else {
            "no longer linked to this objective"
        };
        return Err(Problem::PlanConflict(
            "plan_scope_unavailable",
            format!(
                "{} is {reason}; its plan cannot be confirmed.",
                d.try_get::<&str, _>("project_name")?
            ),
        ));
    }
    let confirmation:String=sqlx::query_scalar("INSERT INTO plan_draft_objective_confirmations(tenant_id,company_id,draft_id,draft_version,from_objective_version,to_objective_version,objective_title,objective_description,confirmed_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7,$8,$9::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(d.try_get::<&str,_>("company_id")?).bind(&key).bind(d.try_get::<i32,_>("version")?).bind(serves).bind(version).bind(title).bind(description).bind(&ctx.user)
        .fetch_one(&mut *ctx.tx).await?;
    sqlx::query("UPDATE plan_drafts SET updated_by=$2::text::uuid WHERE id=$1::text::uuid")
        .bind(&key)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
    change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"plan_draft",version:1}.record(&mut ctx.tx,"plan_draft.objective_confirmed","PlanDraftObjectiveConfirmed",
        json!({"confirmationId":confirmation,"draftVersion":expected,"fromObjectiveVersion":serves,"toObjectiveVersion":version}),
        json!({"draftId":key,"objectiveId":objective,"toObjectiveVersion":version})).await?;
    let dto = full(&mut ctx.tx, &key).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}
