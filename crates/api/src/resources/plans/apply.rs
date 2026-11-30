mod materialize;
use super::*;
use crate::idempotency::PostKey;
use axum::{extract::Request, http::StatusCode};
use std::collections::HashSet;

struct Task {
    key: String,
    title: String,
    dependencies: Vec<String>,
    requirements: Vec<String>,
}

pub(super) async fn apply(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    run(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn run(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param("draftId", key)?;
    let expected = write::expected(req.headers())?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &json!({"expected":expected}),
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return write::response(status, body);
    }
    let d = locked(&mut ctx.tx, &key).await?;
    let status: &str = d.try_get("status")?;
    if status != "applied" {
        check_version(&d, expected)?;
        if status != "ready" {
            return Err(Problem::LifecycleConflict(format!(
                "Only a ready plan draft can be applied; this one is {status}."
            )));
        }
        scope_for_apply(&mut ctx.tx, &d).await?;
        let chosen = selected(&mut ctx.tx, &key).await?;
        validate_requirements(&mut ctx.tx, &key, d.try_get("project_id")?, &chosen).await?;
        materialize::create(&mut ctx, id, &d, &chosen).await?;
    }
    let dto = full(&mut ctx.tx, &key).await?;
    idem.store_status(&mut ctx.tx, StatusCode::OK, &dto).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}

async fn scope_for_apply(tx: &mut Tx, d: &PgRow) -> Result<(), Problem> {
    let objective: &str = d.try_get("objective_id")?;
    let (version, status): (i32, String) =
        sqlx::query_as("SELECT version,status FROM objectives WHERE id=$1::text::uuid FOR SHARE")
            .bind(objective)
            .fetch_one(&mut **tx)
            .await?;
    let original: i32 = d.try_get("objective_version")?;
    let serves:i32=sqlx::query_scalar("SELECT coalesce(max(to_objective_version),$2) FROM plan_draft_objective_confirmations WHERE draft_id=$1::text::uuid")
        .bind(d.try_get::<&str,_>("id")?).bind(original).fetch_one(&mut **tx).await?;
    if version != serves {
        let when = if original == serves {
            "drafted"
        } else {
            "last confirmed"
        };
        return Err(Problem::PlanConflict(
            "plan_objective_changed",
            format!(
                "The objective changed since this plan was {when} (version {serves}, now {version}). Review the objective changes to keep this plan, or draft a new plan from the current objective."
            ),
        ));
    }
    if matches!(status.as_str(), "achieved" | "abandoned") {
        return Err(Problem::PlanConflict(
            "plan_scope_unavailable",
            format!("The objective is {status}; its plan cannot be applied."),
        ));
    }
    let linked: Option<String> = sqlx::query_scalar(
        "SELECT objective_id::text FROM projects WHERE id=$1::text::uuid FOR SHARE",
    )
    .bind(d.try_get::<&str, _>("project_id")?)
    .fetch_one(&mut **tx)
    .await?;
    if linked.as_deref() != Some(objective) {
        return Err(Problem::LifecycleConflict(format!(
            "{} is no longer linked to this objective; its plan cannot be applied.",
            d.try_get::<&str, _>("project_name")?
        )));
    }
    Ok(())
}

async fn selected(tx: &mut Tx, draft: &str) -> Result<Vec<Task>, Problem> {
    let rows=sqlx::query("SELECT key,title,depends_on,requirement_ids::text[] AS requirement_ids FROM plan_draft_tasks WHERE draft_id=$1::text::uuid AND selected ORDER BY position")
        .bind(draft).fetch_all(&mut **tx).await?;
    let tasks = rows
        .into_iter()
        .map(|r| {
            Ok::<_, sqlx::Error>(Task {
                key: r.try_get("key")?,
                title: r.try_get("title")?,
                dependencies: r.try_get("depends_on")?,
                requirements: r.try_get("requirement_ids")?,
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    if tasks.is_empty() {
        return Err(Problem::ResourceConflict(
            "Select at least one task to apply.",
        ));
    }
    let keys: HashSet<_> = tasks.iter().map(|t| t.key.as_str()).collect();
    for task in &tasks {
        for dep in &task.dependencies {
            if !keys.contains(dep.as_str()) {
                return Err(Problem::LifecycleConflict(format!(
                    "\"{}\" depends on {dep}, which is not selected. Select it too or remove the dependency.",
                    task.title
                )));
            }
        }
    }
    let edges: Vec<_> = tasks
        .iter()
        .map(|t| (t.key.as_str(), t.dependencies.as_slice()))
        .collect();
    if let Some(c) = graph::cycle(&edges) {
        return Err(Problem::LifecycleConflict(format!(
            "This change would create a cycle in the planned tasks ({}).",
            c.join(" → ")
        )));
    }
    Ok(tasks)
}

async fn validate_requirements(
    tx: &mut Tx,
    draft: &str,
    project: &str,
    tasks: &[Task],
) -> Result<(), Problem> {
    let ids: Vec<_> = tasks
        .iter()
        .flat_map(|t| &t.requirements)
        .collect::<HashSet<_>>()
        .into_iter()
        .map(String::as_str)
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    let records: Vec<(String,String,String,String)>=sqlx::query_as("SELECT id::text,project_id::text,key,status FROM requirements WHERE id=ANY($1::text[]::uuid[]) ORDER BY id FOR SHARE")
        .bind(&ids).fetch_all(&mut **tx).await?;
    let snapshot: Vec<String> = sqlx::query_scalar(
        "SELECT requirement_id::text FROM plan_draft_requirements WHERE draft_id=$1::text::uuid",
    )
    .bind(draft)
    .fetch_all(&mut **tx)
    .await?;
    let amendments:Vec<(String,String)>=sqlx::query_as("SELECT successor_id::text,unnest(task_keys) FROM plan_draft_requirement_amendments WHERE draft_id=$1::text::uuid").bind(draft).fetch_all(&mut **tx).await?;
    for t in tasks {
        for rid in &t.requirements {
            if !snapshot.contains(rid)
                && !amendments
                    .iter()
                    .any(|(successor, key)| successor == rid && *key == t.key)
            {
                return Err(Problem::PlanConflict(
                    "plan_requirement_unavailable",
                    format!(
                        "\"{}\" is mapped to a requirement this plan was neither drafted against nor amended to. Change the task's requirements, then apply.",
                        t.title
                    ),
                ));
            }
        }
    }
    for t in tasks {
        for rid in &t.requirements {
            let (key, why) = match records.iter().find(|(id, ..)| id == rid) {
                Some((_, p, _, s)) if p == project && s == "agreed" => continue,
                Some((_, p, k, s)) => (
                    k.as_str(),
                    if p == project {
                        s.as_str()
                    } else {
                        "no longer in this project"
                    },
                ),
                None => ("a requirement", "no longer available"),
            };
            return Err(Problem::PlanConflict(
                "plan_requirement_unavailable",
                format!(
                    "\"{}\" is mapped to {key}, which is {why}. Change the task's requirements, then apply.",
                    t.title
                ),
            ));
        }
    }
    Ok(())
}
