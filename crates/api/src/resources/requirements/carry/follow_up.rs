use super::submit::Lineage;
use crate::{
    http::{Problem, RequestId},
    resources::{TenantScope, change::Change},
    tenants::issue,
};
use serde_json::{Value, json};

fn refuse(reason: String) -> Problem {
    let errors = json!([issue("predecessorTaskId", &reason)]);
    Problem::RequirementConflict("follow_up_source_ineligible", reason, Some(errors))
}

pub(super) async fn create(
    ctx: &mut TenantScope,
    id: &RequestId,
    pair: &Lineage,
    data: &Value,
) -> Result<Value, Problem> {
    let source = data["predecessorTaskId"]
        .as_str()
        .ok_or(Problem::Internal)?
        .to_ascii_lowercase();
    sqlx::query("SELECT id FROM tasks WHERE id=$1::text::uuid FOR SHARE")
        .bind(&source)
        .fetch_optional(&mut *ctx.tx)
        .await?;
    let eligibility: Option<String> = sqlx::query_scalar(concat!(
        "SELECT eligibility FROM (",
        include_str!("../carry_candidates.sql"),
        " AND t.id=$2::text::uuid) candidates"
    ))
    .bind(&pair.id)
    .bind(&source)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    match eligibility.as_deref() {
        None => {
            return Err(refuse(format!(
                "Not a task linked to {} and not to {}.",
                pair.predecessor_key, pair.key
            )));
        }
        Some("other_project") => {
            return Err(refuse(format!(
                "This task is in another project; follow-ups are created in {}'s project.",
                pair.key
            )));
        }
        Some("eligible") => {
            return Err(refuse(format!(
                "This task has not started; carry it forward to {} instead.",
                pair.key
            )));
        }
        _ => {}
    }
    let duplicate = || {
        refuse(format!(
            "This task already has a follow-up on {}.",
            pair.key
        ))
    };
    if sqlx::query("SELECT 1 FROM task_follow_ups WHERE requirement_id=$1::text::uuid AND predecessor_task_id=$2::text::uuid")
        .bind(&pair.id).bind(&source).fetch_optional(&mut *ctx.tx).await?.is_some(){return Err(duplicate());}
    let task:String=sqlx::query_scalar("INSERT INTO tasks(tenant_id,company_id,project_id,title,description,acceptance_criteria,created_by,source)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::jsonb,$7::text::uuid,'human') RETURNING id::text")
        .bind(&ctx.tenant).bind(&pair.company).bind(&pair.project).bind(data["title"].as_str()).bind(data["description"].as_str())
        .bind(data["acceptanceCriteria"].to_string()).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
    let link:String=sqlx::query_scalar("INSERT INTO requirement_links(tenant_id,company_id,requirement_id,subject_type,subject_id,created_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,'task',$4::text::uuid,$5::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(&pair.company).bind(&pair.id).bind(&task).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
    let (record,created):(String,String)=sqlx::query_as("INSERT INTO task_follow_ups(tenant_id,company_id,project_id,task_id,predecessor_task_id,
        requirement_id,requirement_version,predecessor_requirement_id,created_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6::text::uuid,$7,$8::text::uuid,$9::text::uuid)
        RETURNING id::text,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")
        .bind(&ctx.tenant).bind(&pair.company).bind(&pair.project).bind(&task).bind(&source).bind(&pair.id).bind(pair.version)
        .bind(&pair.predecessor).bind(&ctx.user).fetch_one(&mut *ctx.tx).await.map_err(|e|match e.as_database_error(){
            Some(d) if d.is_unique_violation()=>duplicate(),
            Some(d) if d.is_check_violation()=>refuse("The task or a requirement changed; reload and try again.".into()),
            _=>e.into()
        })?;
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&task,kind:"task",version:1}.record(&mut ctx.tx,"task.created","TaskCreated",
        json!({"projectId":pair.project,"title":data["title"],"source":"human","followsTaskId":source,"requirementId":pair.id}),
        json!({"taskId":task,"projectId":pair.project})).await?;
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&pair.id,kind:"requirement",version:1}.record(&mut ctx.tx,
        "requirement.task_followed_up","RequirementTaskFollowedUp",json!({"followUpId":record,"key":pair.key,"successorVersion":pair.version,
        "predecessorId":pair.predecessor,"predecessorKey":pair.predecessor_key,"predecessorTaskId":source,"taskId":task,"linkId":link}),
        json!({"requirementId":pair.id,"followUpId":record,"taskId":task,"predecessorTaskId":source})).await?;
    Ok(
        json!({"id":record,"taskId":task,"taskTitle":data["title"],"predecessorTaskId":source,"requirementId":pair.id,
        "requirementVersion":pair.version,"predecessorRequirementId":pair.predecessor,"createdBy":ctx.user,"createdAt":created}),
    )
}
