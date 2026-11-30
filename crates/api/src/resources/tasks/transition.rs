//! Human task state changes and the evidence frozen with a review decision.
mod criteria;
mod input;
mod pull;
mod receipt;
mod reviewed_knowledge;
use super::*;
use std::collections::HashSet;
fn invalid(detail: &str, path: &str, message: &str) -> Problem {
    Problem::ValidationDetail(detail.to_owned(), json!([issue(path, message)]))
}
fn strings(v: &Value) -> Vec<&str> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect()
}
fn allowed(from: &str, to: &str) -> bool {
    matches!(
        (from, to),
        ("proposed" | "blocked" | "failed", "ready" | "cancelled")
            | ("ready", "cancelled" | "blocked")
            | ("running", "blocked")
            | ("in_review", "accepted" | "ready")
    )
}
pub(super) async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    req: Request,
) -> Response {
    transition(&app, &id, &task, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn review_basis(
    ctx: &mut TenantScope,
    task: &Value,
    rework: bool,
) -> Result<String, Problem> {
    let basis: Option<String> = sqlx::query_scalar(concat!(
        "SELECT ",
        include_str!("../review_basis.sql"),
        " FROM tasks t WHERE t.id=$1::text::uuid"
    ))
    .bind(task["id"].as_str())
    .bind(&ctx.user)
    .bind(project_insights::review_roles())
    .fetch_one(&mut *ctx.tx)
    .await?;
    let verb = if rework { "send back" } else { "accept" };
    basis.ok_or_else(|| {
        let message = if !task["reviewerUserId"].is_null() {
            format!("Only the assigned reviewer can {verb} this task (WORK-002).")
        } else if task["createdBy"] == ctx.user {
            format!("You created this task, so another member who may review work must {verb} it (WORK-002).")
        } else {
            format!("You cannot {verb} this task.")
        };
        Problem::ForbiddenMessage(message)
    })
}
async fn transition(
    app: &App,
    id: &RequestId,
    task: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.review").await?;
    let task = uuid_param("taskId", task)?;
    let expected = write::expected_or_zero(req.headers())?;
    let review = input::parse(&req)?;
    let to = review["to"].as_str().ok_or(Problem::Internal)?;
    let reason = review["reason"].as_str().ok_or(Problem::Internal)?;
    let before = view(&mut ctx.tx, &task, true).await?;
    let version = before["version"].as_i64().ok_or(Problem::Internal)?;
    if version != expected {
        return Err(Problem::PreconditionFailed(
            "The task changed since you loaded it. Reload and retry.",
            Some(version as i32),
        ));
    }
    let from = before["state"].as_str().ok_or(Problem::Internal)?;
    if !allowed(from, to) {
        return Err(Problem::LifecycleConflict(format!(
            "A person cannot move a task from {from} to {to}."
        )));
    }
    let accept = to == "accepted";
    let rework = from == "in_review" && to == "ready";
    let decision = accept || rework;
    let basis = if decision {
        Some(review_basis(&mut ctx, &before, rework).await?)
    } else {
        None
    };
    let run = review["reviewedRunId"].as_str();
    let none = review["noEvidenceCited"] == true;
    let mut unique = HashSet::new();
    let ids = strings(&review["evidenceIds"])
        .into_iter()
        .filter(|id| unique.insert(*id))
        .collect::<Vec<_>>();
    if !decision && (run.is_some() || !ids.is_empty() || none) {
        let mut errors = vec![];
        if run.is_some() {
            errors.push(issue("reviewedRunId", "only on a review decision"));
        }
        if !ids.is_empty() {
            errors.push(issue("evidenceIds", "only on a review decision"));
        }
        if none {
            errors.push(issue("noEvidenceCited", "only on acceptance"));
        }
        return Err(Problem::InvalidInput(
            "Only a review decision (in review → ready or accepted) can name a reviewed run or cite evidence.",
            json!(errors),
        ));
    }
    if none && (!accept || !ids.is_empty()) {
        return Err(invalid(
            if accept {
                "Cite evidence or state that none was cited, not both."
            } else {
                "Only an acceptance records that no evidence was cited."
            },
            "noEvidenceCited",
            if accept {
                "evidence is cited"
            } else {
                "only on acceptance"
            },
        ));
    }
    let evidence = if decision {
        receipt::citations(&mut ctx.tx, &task, run, &ids).await?
    } else {
        vec![]
    };
    let cited = evidence
        .iter()
        .map(|r| r.try_get("id"))
        .collect::<Result<Vec<String>, _>>()?;
    criteria::validate(&before, accept, &cited, &review)?;
    let pr = pull::select(&mut ctx.tx, &task, run, &review, accept).await?;
    reviewed_knowledge::check(&mut ctx, accept, run, review.get("reviewedKnowledge")).await?;
    if to == "ready"
        && let Some(open) = readiness::open_dependency(&mut ctx.tx, &task).await?
    {
        return Err(Problem::LifecycleConflict(format!(
            "This task cannot become ready: it depends on \"{}\" ({}), which is {} and not accepted yet.",
            open.try_get::<&str, _>("title")?,
            open.try_get::<&str, _>("id")?,
            open.try_get::<&str, _>("state")?
        )));
    }
    if to == "ready" && !rework {
        let t = readiness::task_row(&mut ctx.tx, &task, false).await?;
        let actor = ctx.user.clone();
        mark_ready(
            &mut ctx,
            id,
            &task,
            &t,
            Ready {
                actor: &actor,
                reason,
                link: None,
            },
        )
        .await?;
        let mut updated = view(&mut ctx.tx, &task, false).await?;
        updated["unblockedDependents"] = json!([]);
        updated["runIntents"] = json!([]);
        ctx.tx.commit().await?;
        return Ok(write::versioned(updated));
    }
    if accept
        && let Some(why) = sqlx::query_scalar::<_, Option<String>>(
            "SELECT design_acceptance_block($1::text::uuid)",
        )
        .bind(&task)
        .fetch_one(&mut *ctx.tx)
        .await?
    {
        return Err(Problem::LifecycleConflict(format!(
            "This task cannot be accepted yet: {why} (DES-006). A creative director or an owner/admin decides re-reviews; a rejected deviation needs a passing review of a newer pull request head."
        )));
    }
    sqlx::query("UPDATE tasks SET state=$2 WHERE id=$1::text::uuid")
        .bind(&task)
        .bind(to)
        .execute(&mut *ctx.tx)
        .await?;
    let company = before["companyId"].as_str().ok_or(Problem::Internal)?;
    let quality = if decision {
        sqlx::query_as::<_, (String, String)>(include_str!("transition/quality.sql"))
            .bind(&task)
            .bind(company)
            .bind(run)
            .bind(if accept { "accepted" } else { "rework" })
            .bind(&ctx.user)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .map(|(r, route)| json!({"runId":r,"route":route}))
    } else {
        None
    };
    let transition:String=sqlx::query_scalar("INSERT INTO task_transitions(tenant_id,company_id,task_id,from_state,to_state,actor_type,actor_id,reason,reviewed_run_id,correlation_id)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,'human',$6::text::uuid,$7,$8::text::uuid,$9::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant)
        .bind(company)
        .bind(&task)
        .bind(from)
        .bind(to)
        .bind(&ctx.user)
        .bind(reason)
        .bind(run)
        .bind(&id.0)
        .fetch_one(&mut *ctx.tx)
        .await?;
    if let Some(pin) = review.get("continueFrom") {
        if !rework {
            return Err(invalid(
                "Only a rework can continue from a pull request.",
                "continueFrom",
                "only on rework",
            ));
        }
        pull::pin(&mut ctx, &before, &transition, pin).await?;
    }
    receipt::cite(&mut ctx, &before, &transition, &evidence).await?;
    let mut metadata = json!({"from":from,"to":to,"reason":reason});
    if let Some(basis) = &basis {
        metadata["reviewBasis"] = json!(basis);
    }
    if decision {
        metadata["transitionId"] = json!(transition);
        metadata["reviewedRunId"] = json!(run);
        metadata["evidenceIds"] = json!(cited);
        metadata["qualitySample"] = json!(quality);
    }
    let mut unblocked = Vec::new();
    if accept {
        metadata["receipt"] = receipt::record(
            &mut ctx,
            &before,
            &transition,
            &review,
            basis.as_deref().ok_or(Problem::Internal)?,
            &pr,
            &cited,
        )
        .await?;
        knowledge::ingest::task(&mut ctx, id, &before, &transition, &review, &cited).await?;
        let rows = sqlx::query(include_str!("transition/unblocked.sql"))
            .bind(&task)
            .fetch_all(&mut *ctx.tx)
            .await?;
        for r in rows {
            unblocked.push(json!({"taskId":r.try_get::<&str,_>("id")?,"title":r.try_get::<&str,_>("title")?,"state":r.try_get::<&str,_>("state")?}));
        }
    }
    metadata["unblockedDependents"] =
        json!(unblocked.iter().map(|t| &t["taskId"]).collect::<Vec<_>>());
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &task,
        kind: "task",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        &format!("task.{to}"),
        "TaskTransitioned",
        metadata,
        json!({"taskId":task,"from":from,"to":to}),
    )
    .await?;
    let mut outcomes = if accept || to == "cancelled" {
        let dependents:Vec<String>=sqlx::query_scalar("SELECT d.task_id::text FROM task_dependencies d JOIN task_run_intents i ON i.task_id=d.task_id AND i.state='active' WHERE d.depends_on_task_id=$1::text::uuid")
        .bind(&task)
        .fetch_all(&mut *ctx.tx)
        .await?;
        released(
            app,
            &mut ctx,
            id,
            &dependents,
            &json!({"closedTaskId":task}),
        )
        .await?
    } else {
        vec![]
    };
    let mut updated = view(&mut ctx.tx, &task, false).await?;
    ctx.tx.commit().await?;
    settle(app, &ctx.tenant, &ctx.user, id, &mut outcomes).await;
    updated["unblockedDependents"] = json!(unblocked);
    updated["runIntents"] = json!(outcomes);
    Ok(write::versioned(updated))
}
