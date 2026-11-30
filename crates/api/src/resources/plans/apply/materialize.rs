use super::*;

pub(super) async fn create(
    ctx: &mut TenantScope,
    id: &RequestId,
    d: &PgRow,
    tasks: &[Task],
) -> Result<(), Problem> {
    let draft: &str = d.try_get("id")?;
    let project: &str = d.try_get("project_id")?;
    let company: &str = d.try_get("company_id")?;
    let objective: &str = d.try_get("objective_id")?;
    let change = change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: draft,
        kind: "plan_draft",
        version: 1,
    };
    let mut created = HashMap::new();
    let mut task_ids = Vec::new();
    for t in tasks {
        let task:String=sqlx::query_scalar("INSERT INTO tasks(tenant_id,company_id,project_id,title,description,acceptance_criteria,source,source_ref,created_by)
            SELECT $1::text::uuid,$2::text::uuid,$3::text::uuid,title,description,acceptance_criteria,'plan_draft',$4::text,$5::text::uuid FROM plan_draft_tasks
            WHERE draft_id=$4::text::uuid AND key=$6 RETURNING id::text")
            .bind(&ctx.tenant).bind(company).bind(project).bind(draft).bind(&ctx.user).bind(&t.key).fetch_one(&mut *ctx.tx).await?;
        change::Change {
            key: &task,
            kind: "task",
            ..change
        }
        .record(
            &mut ctx.tx,
            "task.created",
            "TaskCreated",
            json!({"projectId":project,"title":t.title,"source":"plan_draft","sourceRef":draft}),
            json!({"taskId":task,"projectId":project}),
        )
        .await?;
        task_ids.push(task.clone());
        created.insert(t.key.as_str(), task);
    }
    for t in tasks {
        let task = created.get(t.key.as_str()).ok_or(Problem::Internal)?;
        for key in &t.dependencies {
            let dep = created.get(key.as_str()).ok_or(Problem::Internal)?;
            sqlx::query("INSERT INTO task_dependencies(tenant_id,company_id,task_id,depends_on_task_id,reason) VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5)")
                .bind(&ctx.tenant).bind(company).bind(task).bind(dep).bind(format!("Planned together in plan draft {draft}.")).execute(&mut *ctx.tx).await
                .map_err(|e|if e.as_database_error().is_some_and(|d|d.is_check_violation()){Problem::ResourceConflict("This change would create a cycle in the task dependencies.")}else{e.into()})?;
            change::Change {
                key: task,
                kind: "task",
                ..change
            }
            .record(
                &mut ctx.tx,
                "task.dependency_added",
                "TaskDependencyAdded",
                json!({"dependsOnTaskId":dep,"reason":"plan draft","draftId":draft}),
                json!({"taskId":task,"dependsOnTaskId":dep}),
            )
            .await?;
        }
    }
    let mut links = 0;
    for t in tasks {
        let task = created.get(t.key.as_str()).ok_or(Problem::Internal)?;
        for rid in &t.requirements {
            let link:String=sqlx::query_scalar("INSERT INTO requirement_links(tenant_id,company_id,requirement_id,subject_type,subject_id,created_by)
                VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,'task',$4::text::uuid,$5::text::uuid) RETURNING id::text")
                .bind(&ctx.tenant).bind(company).bind(rid).bind(task).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
            change::Change{key:rid,kind:"requirement",..change}.record(&mut ctx.tx,"requirement.link_added","RequirementLinked",
                json!({"linkId":link,"subjectType":"task","subjectId":task,"source":"plan_draft","draftId":draft}),
                json!({"requirementId":rid,"linkId":link,"subjectType":"task"})).await?;
            links += 1;
        }
        sqlx::query("UPDATE plan_draft_tasks SET created_task_id=$3::text::uuid WHERE draft_id=$1::text::uuid AND key=$2")
            .bind(draft).bind(&t.key).bind(task).execute(&mut *ctx.tx).await?;
    }
    sqlx::query("UPDATE plan_drafts SET status='applied',applied_at=clock_timestamp(),applied_by=$2::text::uuid,updated_by=$2::text::uuid WHERE id=$1::text::uuid")
        .bind(draft).bind(&ctx.user).execute(&mut *ctx.tx).await?;
    change.record(&mut ctx.tx,"plan_draft.applied","PlanDraftApplied",
        json!({"objectiveId":objective,"projectId":project,"taskIds":task_ids,"requirementLinks":links}),
        json!({"draftId":draft,"objectiveId":objective,"taskIds":task_ids})).await
}
