use super::*;
use axum::extract::Request;
const CHANGED: &str = "The next task changed since it was read; reload to see the current choice.";
fn stale() -> Problem {
    Problem::PreconditionFailed(CHANGED, None)
}

pub(in crate::resources::readiness) async fn get(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &project, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn read(
    app: &App,
    headers: &HeaderMap,
    project: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let project = uuid_param("projectId", project)?;
    let (token, find) = parameters(raw, true)?;
    let row = sqlx::query(include_str!("choice.sql"))
        .bind(&project)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let company: &str = row.try_get("company_id")?;
    let version: i32 = row.try_get("version")?;
    let updater: Option<&str> = row.try_get("updated_by")?;
    let name: Option<&str> = row.try_get("display_name")?;
    let updated_by=updater.map(|u|json!({"id":u,"name":if u==ctx.user{"you".into()}else{name.map(str::to_owned).unwrap_or_else(||format!("a former member ({})",&u[..8]))}}));
    let list = format!(
        "next-task-employees\n{}\n{project}\n{}",
        ctx.tenant, ctx.user
    );
    let resume = token
        .as_deref()
        .map(|t| scan::open(app, &list, t))
        .transpose()?;
    let (task, readiness) = if let Some(task_id) = row.try_get::<Option<&str>, _>("task_id")? {
        let task = json!({"id":task_id,"title":row.try_get::<&str,_>("title")?,"state":row.try_get::<&str,_>("state")?,"version":row.try_get::<i32,_>("task_version")?});
        let options = Choice {
            list: &list,
            version: version as usize,
            find,
            resume,
        };
        (
            task,
            assess_choice(app, &mut ctx, company, &project, task_id, options).await?,
        )
    } else {
        (Value::Null, Value::Null)
    };
    let choose = aicos_authz::can(&ctx.role, "task.write");
    ctx.tx.commit().await?;
    Ok(write::versioned(
        json!({"projectId":project,"companyId":company,"version":version,"task":task,"readiness":readiness,"updatedBy":updated_by,"updatedAt":row.try_get::<Option<&str>,_>("updated_at")?,"clearedBy":row.try_get::<Option<&str>,_>("cleared_state")?,"choosePermitted":choose,"chooseLabel":if choose{"Choose the next task"}else{"Owners, admins and members can choose the next task"},"generatedAt":now()}),
    ))
}
struct Choice<'a> {
    list: &'a str,
    version: usize,
    find: bool,
    resume: Option<scan::Position>,
}
async fn assess_choice(
    app: &App,
    ctx: &mut TenantScope,
    company: &str,
    project: &str,
    task_id: &str,
    choice: Choice<'_>,
) -> Result<Value, Problem> {
    let row = sqlx::query(include_str!("chosen_task.sql"))
        .bind(task_id)
        .bind(project)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let owned = row.try_get::<Option<&str>, _>("owning_project_id")? == Some(project);
    let task = Task::from_row(row)?;
    let coding = task.repo.is_some();
    let mut view = json!({"kind":null,"match":null,"best":null,"judged":0,"candidates":0,"complete":true,"cursor":null,"continued":false,"restarted":false,"recovered":[]});
    if task.authorized {
        view["kind"] = json!("authorized");
        return Ok(view);
    }
    if coding && !owned {
        if choice.find {
            return Err(Problem::CodedConflict("next_task_repository_outside_project","The Next task names a repository of another project, so it is not a repository-free task; choose one of this project’s repositories for it.".into(),None));
        }
        view["kind"] = json!("repository_outside_project");
        return Ok(view);
    }
    if !coding {
        view["kind"] = json!("not_coding");
        let searched = choice.find || choice.resume.is_some();
        view["employee"] = json!({"searched":searched,"findLabel":"Find an employee for this task","match":null,"best":null});
        if !searched {
            return Ok(view);
        }
    }
    let employees = employees(&mut ctx.tx, company).await?;
    let eligible = employees
        .iter()
        .filter(|a| !a.routes.is_empty() && (!coding || a.coder()))
        .collect::<Vec<_>>();
    if coding && eligible.is_empty() {
        view["kind"] = json!("no_coding_employee");
        return Ok(view);
    }
    let policy = runtime_config::policy(&mut ctx.tx, company).await?;
    let prefix = if coding {
        "policy"
    } else {
        "repository-free policy"
    };
    let basis = format!("{prefix} v{}", policy["version"]);
    let flat = candidates(&[&task], &eligible, &policy, coding);
    let resume = choice.resume.map(|p| {
        if p.nt.as_deref() == Some(task_id) && p.nv == Some(choice.version) {
            p
        } else {
            scan::Position::default()
        }
    });
    let mut search = scan::find(
        ctx,
        app.pools.enabled,
        &flat,
        resume,
        &basis,
        Mode {
            collect: false,
            coding,
        },
    )
    .await?;
    if let Some(pos) = &mut search.next {
        pos.nt = Some(task_id.to_owned());
        pos.nv = Some(choice.version);
    }
    let info = search.summary(app, choice.list, true)?;
    for key in [
        "judged",
        "candidates",
        "complete",
        "cursor",
        "continued",
        "restarted",
        "recovered",
    ] {
        view[key] = info[key].clone();
    }
    if coding {
        view["kind"] = json!("blocked");
    }
    if let Some(pair) = &search.pair {
        let mut item = pair_view(pair);
        if !coding {
            item.as_object_mut()
                .ok_or(Problem::Internal)?
                .remove("repository");
            item["limits"] = pair.preview["limits"].clone();
            item["policyVersion"] = pair.preview["policyVersion"].clone();
        }
        let key = if pair.count == 0 && pair.preview["ready"] == true {
            add_start(&mut item, pair, &ctx.role);
            if coding {
                view["kind"] = json!("runnable");
            }
            "match"
        } else {
            remedy::add(ctx, &mut item, pair, company, project, &policy).await?;
            "best"
        };
        if coding {
            view[key] = item;
        } else {
            view["employee"][key] = item;
        }
    }
    Ok(view)
}
pub(in crate::resources::readiness) async fn put(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    req: Request,
) -> Response {
    save(&app, &id, &project, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn save(app: &App, id: &RequestId, project: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let project = uuid_param("projectId", project)?;
    let expected = write::expected_or_zero(req.headers())?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let field = body.get("taskId");
    let task = field.and_then(Value::as_str);
    match field {
        Some(Value::Null) => (),
        Some(Value::String(s)) if valid_dto_uuid(s) => (),
        Some(Value::String(_)) => errors.push(crate::tenants::issue("taskId", "Invalid UUID")),
        _ => errors.push(crate::tenants::issue(
            "taskId",
            &format!(
                "Invalid input: expected string, received {}",
                crate::tenants::type_name(field)
            ),
        )),
    }
    input::check_keys(body, &["taskId"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let company: String =
        sqlx::query_scalar("SELECT company_id::text FROM projects WHERE id=$1::text::uuid")
            .bind(&project)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    if let Some(t) = task {
        let state:String=sqlx::query_scalar("SELECT state FROM tasks WHERE id=$1::text::uuid AND project_id=$2::text::uuid FOR SHARE").bind(t).bind(&project).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::MissingDetail("The task was not found among this project’s tasks."))?;
        if matches!(state.as_str(), "accepted" | "cancelled") {
            return Err(Problem::CodedConflict(
                "next_task_unavailable",
                format!(
                    "The task is {state}, so it cannot be the next task; nothing was recorded."
                ),
                None,
            ));
        }
    }
    let current=sqlx::query("SELECT version,task_id::text FROM project_next_tasks WHERE project_id=$1::text::uuid FOR UPDATE").bind(&project).fetch_optional(&mut *ctx.tx).await?;
    let previous = current
        .as_ref()
        .map(|r| r.try_get::<Option<String>, _>("task_id"))
        .transpose()?
        .flatten();
    let version: i32 = if expected == 0 {
        if current.is_some() {
            return Err(stale());
        }
        sqlx::query_scalar("INSERT INTO project_next_tasks (tenant_id,company_id,project_id,task_id,updated_by) VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid) ON CONFLICT(tenant_id,project_id) DO NOTHING RETURNING version")
            .bind(&ctx.tenant).bind(&company).bind(&project).bind(task).bind(&ctx.user).fetch_optional(&mut *ctx.tx).await?.ok_or_else(stale)?
    } else {
        let old: i32 = current.ok_or_else(stale)?.try_get("version")?;
        if i64::from(old) != expected {
            return Err(stale());
        }
        sqlx::query_scalar("UPDATE project_next_tasks SET task_id=$2::text::uuid, updated_by=$3::text::uuid WHERE project_id=$1::text::uuid AND version=$4 RETURNING version")
            .bind(&project).bind(task).bind(&ctx.user).bind(old).fetch_optional(&mut *ctx.tx).await?.ok_or_else(stale)?
    };
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &project,
        kind: "project",
        version,
    }
    .record(
        &mut ctx.tx,
        if task.is_some() {
            "project.next_task_chosen"
        } else {
            "project.next_task_cleared"
        },
        "ProjectNextTaskChanged",
        json!({"taskId":task,"previousTaskId":previous,"version":version}),
        json!({"projectId":project,"taskId":task}),
    )
    .await?;
    ctx.tx.commit().await?;
    read(app, req.headers(), &project, "").await
}
