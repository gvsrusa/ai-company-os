use super::submit::Lineage;
use crate::{
    http::{Problem, RequestId},
    resources::{TenantScope, change::Change},
    tenants::issue,
};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub(super) async fn apply(
    ctx: &mut TenantScope,
    id: &RequestId,
    pair: &Lineage,
    data: &Value,
) -> Result<Value, Problem> {
    let submitted: Vec<String> =
        serde_json::from_value(data["taskIds"].clone()).map_err(|_| Problem::Internal)?;
    let submitted: Vec<_> = submitted
        .into_iter()
        .map(|id| id.to_ascii_lowercase())
        .collect();
    let mut wanted = submitted.clone();
    wanted.sort();
    sqlx::query("SELECT id FROM tasks WHERE id=ANY($1::text[]::uuid[]) ORDER BY id FOR UPDATE")
        .bind(&wanted)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let found: HashMap<String, String> = sqlx::query_as(concat!(
        "SELECT id::text,eligibility FROM (",
        include_str!("../carry_candidates.sql"),
        " AND t.id=ANY($2::text[]::uuid[])) candidates"
    ))
    .bind(&pair.id)
    .bind(&wanted)
    .fetch_all(&mut *ctx.tx)
    .await?
    .into_iter()
    .collect();
    let already:HashSet<String>=sqlx::query_scalar("SELECT subject_id::text FROM requirement_links WHERE requirement_id=$1::text::uuid AND subject_type='task' AND subject_id=ANY($2::text[]::uuid[])")
        .bind(&pair.id).bind(&wanted).fetch_all(&mut *ctx.tx).await?.into_iter().collect();
    let mut errors = vec![];
    let mut reasons = vec![];
    for (index, task) in submitted.iter().enumerate() {
        let reason = if already.contains(task) {
            format!("This task is already linked to {}.", pair.key)
        } else {
            match found.get(task).map(String::as_str) {
                None => format!("Not a task linked to {}.", pair.predecessor_key),
                Some("other_project") => "This task is in another project.".into(),
                Some("task_state") => "This task is no longer proposed or ready.".into(),
                Some("has_run") => "This task has already been run.".into(),
                Some("launch_authorized") => "This task has a run authorized to start.".into(),
                Some("eligible") => continue,
                _ => return Err(Problem::Internal),
            }
        };
        errors.push(issue(&format!("taskIds.{index}"), &reason));
        reasons.push(reason);
    }
    if !errors.is_empty() {
        return Err(Problem::RequirementConflict(
            "carry_forward_task_ineligible",
            format!(
                "Only unstarted tasks of this project that are linked to {} can be carried forward to {}: {}",
                pair.predecessor_key,
                pair.key,
                reasons.join(" ")
            ),
            Some(json!(errors)),
        ));
    }
    let record:String=sqlx::query_scalar("INSERT INTO requirement_carry_forwards
        (tenant_id,company_id,project_id,predecessor_id,predecessor_version,successor_id,successor_version,task_ids,created_by)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid,$7,$8::text[]::uuid[],$9::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(&pair.company).bind(&pair.project).bind(&pair.predecessor).bind(pair.predecessor_version)
        .bind(&pair.id).bind(pair.version).bind(&wanted).bind(&ctx.user).fetch_one(&mut *ctx.tx).await.map_err(|e|{
            if e.as_database_error().is_some_and(|d|d.is_check_violation()){Problem::RequirementConflict("carry_forward_task_ineligible","A chosen task or requirement changed; reload and choose again.".into(),None)}else{e.into()}
        })?;
    let links:Vec<String>=sqlx::query_scalar("INSERT INTO requirement_links (tenant_id,company_id,requirement_id,subject_type,subject_id,created_by)
        SELECT $1::text::uuid,$2::text::uuid,$3::text::uuid,'task',tid,$5::text::uuid FROM unnest($4::text[]::uuid[]) AS tid RETURNING id::text")
        .bind(&ctx.tenant).bind(&pair.company).bind(&pair.id).bind(&wanted).bind(&ctx.user).fetch_all(&mut *ctx.tx).await?;
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&pair.id,kind:"requirement",version:1}
        .record(&mut ctx.tx,"requirement.tasks_carried_forward","RequirementTasksCarriedForward",json!({"carryForwardId":record,
            "key":pair.key,"successorVersion":pair.version,"predecessorId":pair.predecessor,"predecessorKey":pair.predecessor_key,
            "predecessorVersion":pair.predecessor_version,"taskIds":wanted,"linkIds":links}),
            json!({"requirementId":pair.id,"predecessorId":pair.predecessor,"carryForwardId":record,"taskIds":wanted})).await?;
    super::load(&mut ctx.tx, &pair.id).await
}
