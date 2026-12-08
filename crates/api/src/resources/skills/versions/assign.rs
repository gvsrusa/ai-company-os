//! Employee assignments (owners/admins) and task exclusions (members who start runs).
use super::*;
use crate::resources::{change::Change, write};

/// `SkillAssignmentUpdate` (strict).
fn assign_body(obj: &Map<String, Value>) -> Result<bool, Problem> {
    let mut errors = vec![];
    input::check_keys(obj, &["assigned"], &mut errors);
    let assigned = match obj.get("assigned") {
        Some(Value::Bool(b)) => *b,
        other => {
            errors.push(issue(
                "assigned",
                &format!(
                    "Invalid input: expected boolean, received {}",
                    crate::tenants::type_name(other)
                ),
            ));
            false
        }
    };
    if errors.is_empty() {
        Ok(assigned)
    } else {
        Err(input::invalid(errors))
    }
}

/// `PUT /v1/agents/{agent_id}/skills/{key}` (agent.manage, If-Match: the assignment revision,
/// `"0"` before the first). Assigning needs an active installation; removing is always allowed.
/// Assigning grants nothing: a skill whose tools the employee lacks is excluded from its runs.
pub(super) async fn assign(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((agent, key)): Path<(String, String)>,
    req: Request,
) -> Response {
    let rid = id.clone();
    async move {
        let mut ctx = scope(&app, req.headers(), None, "agent.manage").await?;
        let agent = uuid_param("agentId", &agent)?;
        let key = key_param(&key)?;
        let expected = write::expected_or_zero(req.headers())?;
        let assigned = assign_body(input::object(&req)?)?;
        let (company, name, status) = agent_company(&mut ctx.tx, &agent).await?;
        lock_key(&mut ctx.tx, &company, &key).await?;
        let row: Option<(String, i32)> = sqlx::query_as(
            "SELECT state,revision FROM skill_assignments
              WHERE company_id=$1::text::uuid AND agent_id=$2::text::uuid AND skill_key=$3",
        )
        .bind(&company)
        .bind(&agent)
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let current = row.as_ref().map_or(0, |r| r.1);
        if i64::from(current) != expected {
            return Err(stale(format!(
                "{name}'s assignment of {key} changed since you loaded it (now revision {current}). Nothing changed. Reload and retry."
            )));
        }
        if assigned && status == "retired" {
            return Err(Problem::LifecycleConflict(format!(
                "{name} is retired; a retired employee is given no skills."
            )));
        }
        if assigned
            && !installed(&mut ctx.tx, &company, &key)
                .await?
                .is_some_and(|(_, s, _)| s == "active")
        {
            return Err(Problem::CodedConflict(
                "conflict",
                format!("{key} is not installed and active in this company. Nothing was assigned. Install a version first."),
                Some(json!([{"path":"assigned","message":"no active installation"}])),
            ));
        }
        let state = if assigned { "assigned" } else { "removed" };
        let changed = row.as_ref().is_none_or(|r| r.0 != state);
        if changed {
            let next: i32 = sqlx::query_scalar(
                "INSERT INTO skill_assignments (tenant_id,company_id,agent_id,skill_key,state,revision,updated_by)
                 VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,1,$6::text::uuid)
                 ON CONFLICT (tenant_id,company_id,agent_id,skill_key) DO UPDATE
                   SET state=EXCLUDED.state,revision=skill_assignments.revision+1,
                       updated_by=EXCLUDED.updated_by,updated_at=now()
                 RETURNING revision",
            )
            .bind(&ctx.tenant)
            .bind(&company)
            .bind(&agent)
            .bind(&key)
            .bind(state)
            .bind(&ctx.user)
            .fetch_one(&mut *ctx.tx)
            .await?;
            Change {
                tenant: &ctx.tenant,
                user: &ctx.user,
                id: &id,
                key: &agent,
                kind: "agent",
                version: next,
            }
            .record(
                &mut ctx.tx,
                if assigned { "skill.assigned" } else { "skill.unassigned" },
                if assigned { "SkillAssigned" } else { "SkillUnassigned" },
                json!({"companyId":company,"key":key,"revision":next}),
                json!({"agentId":agent,"companyId":company,"key":key}),
            )
            .await?;
        }
        let required = match installation(&mut ctx.tx, &company, &key).await? {
            Some(i) => manifest::strings(&i["version"]["requiredTools"]),
            None => vec![],
        };
        let view = catalog::assignments(&mut ctx.tx, &company, &key, &required)
            .await?
            .into_iter()
            .find(|a| a["agentId"] == agent.as_str())
            .ok_or(Problem::Missing)?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(view).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&rid))
}

async fn exclusions(tx: &mut Tx, task: &str) -> Result<Vec<Value>, Problem> {
    let rows: Vec<(String,)> = sqlx::query_as(concat!(
        "SELECT json_build_object('key',skill_key,
           'createdBy',json_build_object('id',created_by,'you',created_by=auth.current_user_id()),
           'createdAt',",
        iso!("created_at"),
        ")::text FROM skill_task_exclusions WHERE task_id=$1::text::uuid ORDER BY skill_key"
    ))
    .bind(task)
    .fetch_all(&mut **tx)
    .await?;
    rows.iter().map(|(j,)| parse(j)).collect()
}

async fn set_exclusion(
    app: &App,
    id: &RequestId,
    task: &str,
    key: &str,
    req: Request,
    exclude: bool,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let task = uuid_param("taskId", task)?;
    let key = key_param(key)?;
    let (company, version): (String, i32) =
        sqlx::query_as("SELECT company_id::text,version FROM tasks WHERE id=$1::text::uuid")
            .bind(&task)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    // A running run of this task observes the exclusion at its next effect.
    lock_activation(&mut ctx.tx, &ctx.tenant).await?;
    let changed = if exclude {
        sqlx::query(
            "INSERT INTO skill_task_exclusions (tenant_id,company_id,task_id,skill_key,created_by)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::uuid)
             ON CONFLICT DO NOTHING",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&task)
        .bind(&key)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?
        .rows_affected()
    } else {
        sqlx::query(
            "DELETE FROM skill_task_exclusions WHERE task_id=$1::text::uuid AND skill_key=$2",
        )
        .bind(&task)
        .bind(&key)
        .execute(&mut *ctx.tx)
        .await?
        .rows_affected()
    };
    if changed > 0 {
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: &task,
            kind: "task",
            version,
        }
        .record(
            &mut ctx.tx,
            if exclude {
                "skill.excluded"
            } else {
                "skill.included"
            },
            if exclude {
                "SkillExcluded"
            } else {
                "SkillIncluded"
            },
            json!({"companyId":company,"key":key}),
            json!({"taskId":task,"companyId":company,"key":key}),
        )
        .await?;
    }
    let body =
        json!({"taskId":task,"companyId":company,"excluded":exclusions(&mut ctx.tx, &task).await?});
    ctx.tx.commit().await?;
    Ok(Entity(body).into_response())
}

/// `PUT /v1/tasks/{task_id}/skill-exclusions/{key}` (run.start): this task's runs are not given
/// the skill; a run already given it is refused its next effect.
pub(super) async fn exclude(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((task, key)): Path<(String, String)>,
    req: Request,
) -> Response {
    set_exclusion(&app, &id, &task, &key, req, true)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

/// `DELETE /v1/tasks/{task_id}/skill-exclusions/{key}` (run.start): later runs may be given it.
pub(super) async fn include(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((task, key)): Path<(String, String)>,
    req: Request,
) -> Response {
    set_exclusion(&app, &id, &task, &key, req, false)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
