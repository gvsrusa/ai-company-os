mod fields;
use super::*;
use crate::tenants::issue;
use axum::extract::Request;
use std::collections::HashSet;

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

fn invalid(detail: String, message: String) -> Problem {
    Problem::ValidationDetail(detail, json!([issue("tasks", &message)]))
}

fn check_graph(current: &[Value], edits: &[Value]) -> Result<(), Problem> {
    let keys: HashSet<_> = current.iter().filter_map(|t| t["key"].as_str()).collect();
    for e in edits {
        let key = e["key"].as_str().ok_or(Problem::Internal)?;
        if !keys.contains(key) {
            return Err(invalid(
                format!("The draft has no task {key}."),
                format!("unknown key {key}"),
            ));
        }
    }
    let mut graph = Vec::new();
    for t in current {
        let key = t["key"].as_str().ok_or(Problem::Internal)?;
        let next = edits
            .iter()
            .find(|e| e["key"] == key)
            .and_then(|e| e.get("dependsOn"))
            .unwrap_or(&t["dependsOn"]);
        let deps: Vec<String> =
            serde_json::from_value(next.clone()).map_err(|_| Problem::Internal)?;
        for dep in &deps {
            if dep == key || !keys.contains(dep.as_str()) {
                let why = if dep == key {
                    "itself"
                } else {
                    "no such task in this draft"
                };
                return Err(invalid(
                    format!("Task {key} cannot depend on {dep}: {why}."),
                    format!("invalid dependency {key} → {dep}"),
                ));
            }
        }
        graph.push((key, deps));
    }
    let edges: Vec<_> = graph
        .iter()
        .map(|(k, deps)| (*k, deps.as_slice()))
        .collect();
    if let Some(path) = graph::cycle(&edges) {
        return Err(Problem::LifecycleConflict(format!(
            "These dependencies would form a cycle ({}).",
            path.join(" → ")
        )));
    }
    Ok(())
}

fn check_requirements(d: &Value, current: &[Value], edits: &[Value]) -> Result<(), Problem> {
    let requirements = d["requirements"].as_array().ok_or(Problem::Internal)?;
    let amendments = d["amendments"].as_array().ok_or(Problem::Internal)?;
    for e in edits {
        let Some(ids) = e["requirementIds"].as_array() else {
            continue;
        };
        let key = e["key"].as_str().ok_or(Problem::Internal)?;
        let had = current
            .iter()
            .find(|t| t["key"] == key)
            .and_then(|t| t["requirementIds"].as_array())
            .ok_or(Problem::Internal)?;
        for rid in ids {
            let (name, status) = if let Some(r) = requirements.iter().find(|r| &r["id"] == rid) {
                (&r["key"], &r["currentStatus"])
            } else if let Some(a) = amendments.iter().find(|a| {
                &a["successorId"] == rid
                    && a["taskKeys"]
                        .as_array()
                        .is_some_and(|ks| ks.contains(&e["key"]))
            }) {
                (&a["successorKey"], &a["successorCurrentStatus"])
            } else {
                return Err(invalid(
                    format!("Task {key} can map only to requirements selected for this plan."),
                    format!(
                        "requirement {} is not in this plan",
                        rid.as_str().ok_or(Problem::Internal)?
                    ),
                ));
            };
            if !had.contains(rid) && status != "agreed" {
                return Err(Problem::PlanConflict(
                    "plan_requirement_unavailable",
                    format!(
                        "{} is {}; map task {key} to agreed requirements only.",
                        name.as_str().ok_or(Problem::Internal)?,
                        status.as_str().ok_or(Problem::Internal)?
                    ),
                ));
            }
        }
    }
    Ok(())
}
async fn edit(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param("draftId", key)?;
    let expected = write::expected(req.headers())?;
    let edits = fields::parse(&req)?;
    let row = locked(&mut ctx.tx, &key).await?;
    check_version(&row, expected)?;
    let status: &str = row.try_get("status")?;
    if status != "ready" {
        return Err(Problem::LifecycleConflict(format!(
            "Only a ready plan draft can be edited; this one is {status}."
        )));
    }
    let d = full(&mut ctx.tx, &key).await?;
    let tasks = d["tasks"].as_array().ok_or(Problem::Internal)?;
    check_graph(tasks, &edits)?;
    check_requirements(&d, tasks, &edits)?;
    for e in &edits {
        sqlx::query(include_str!("edit/update.sql"))
            .bind(&key)
            .bind(e.to_string())
            .execute(&mut *ctx.tx)
            .await?;
    }
    sqlx::query("UPDATE plan_drafts SET updated_by=$2::text::uuid WHERE id=$1::text::uuid")
        .bind(&key)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
    let keys: Vec<_> = edits.iter().map(|e| &e["key"]).collect();
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "plan_draft",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "plan_draft.updated",
        "PlanDraftUpdated",
        json!({"keys":keys,"fromVersion":expected}),
        json!({"draftId":key,"objectiveId":d["objectiveId"]}),
    )
    .await?;
    let dto = full(&mut ctx.tx, &key).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}
