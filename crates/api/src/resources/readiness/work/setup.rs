//! Project onboarding and delivery progress, derived from the same preview used for a run start.
mod catalog;
mod delivery;
pub(in crate::resources::readiness) mod home;
mod recovery;
use super::*;
use catalog::{Application, Repo};
use std::collections::HashSet;

fn subject(kind: &str, id: &str) -> Value {
    json!({"type":kind,"id":id})
}
fn link(label: impl AsRef<str>, target: Value) -> Value {
    json!({"label":label.as_ref(),"subject":target})
}
fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}
fn cap(v: &str) -> String {
    let mut chars = v.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    format!("{}{}", first.to_uppercase(), chars.as_str())
}
fn step(key: &str, state: &str, evidence: impl AsRef<str>, extra: Value) -> Value {
    let title = match key {
        "application" => "Application owned by this project",
        "repository_registered" => "Repository registered",
        "repository_verified" => "Repository verified",
        "github_connection" => "GitHub connection active",
        "coding_employee" => "AI employee who can change code",
        "execution_policy" => "Execution policy allows it",
        "ready_task" => "A ready task with the repository",
        "run_preview" => "Run preview is clean",
        "inspect_result" => "Inspect the result",
        "review_decision" => "Review or request changes",
        "first_deliverable_accepted" => "First deliverable accepted",
        _ => unreachable!("unknown checklist step"),
    };
    let mut obj = json!({"key":key,"title":title,"observedAt":null,"subject":null,"links":[],"nextAction":null,"state":state,"evidence":evidence.as_ref()});
    if let Value::Object(fields) = extra {
        obj.as_object_mut().unwrap().extend(fields);
    }
    obj
}
fn waiting(key: &str, evidence: &str) -> Value {
    step(key, "waiting", evidence, Value::Null)
}

#[derive(Default)]
struct Options {
    task: Option<String>,
    cursor: Option<String>,
    all: bool,
}
impl Options {
    fn parse(raw: &str) -> Result<Self, Problem> {
        let fields = query::fields(raw);
        let mut errors = vec![];
        let task = fields
            .get("task")
            .and_then(|_| query::uuid(&fields, "task", &mut errors))
            .map(str::to_owned);
        let cursor = super::cursor_token(&fields, &mut errors);
        let all = fields.get("scan").is_some();
        if all && fields["scan"] != "all" {
            errors.push(crate::tenants::issue(
                "scan",
                r#"Invalid input: expected "all""#,
            ))
        }
        input::check_keys(&fields, &["task", "cursor", "scan"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        Ok(Self { task, cursor, all })
    }
}
pub(in crate::resources::readiness) async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    get(&app, &headers, &project, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn get(
    app: &App,
    headers: &HeaderMap,
    project: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let opts = Options::parse(raw)?;
    let project = uuid_param("projectId", project)?;
    let value = checklist(app, &mut ctx, &project, opts).await?;
    ctx.tx.commit().await?;
    Ok(Entity(value).into_response())
}
fn decode<T: serde::de::DeserializeOwned>(raw: &str) -> Result<T, Problem> {
    serde_json::from_str(raw).map_err(|_| Problem::Internal)
}
async fn checklist(
    app: &App,
    ctx: &mut TenantScope,
    project: &str,
    opts: Options,
) -> Result<Value, Problem> {
    let row = sqlx::query(include_str!("setup/inventory.sql"))
        .bind(project)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let company: &str = row.try_get("company_id")?;
    let apps: Vec<Application> = decode(row.try_get("apps")?)?;
    let repos: Vec<Repo> = decode(row.try_get("repos")?)?;
    let first_success: Option<Value> = row
        .try_get::<Option<&str>, _>("first_success")?
        .map(decode)
        .transpose()?;
    let choice: Option<&str> = row.try_get("choice")?;
    let version: Option<i32> = row.try_get("choice_version")?;
    let mut states = HashMap::new();
    let mut tasks = Vec::new();
    for r in sqlx::query(include_str!("setup/tasks.sql"))
        .bind(project)
        .fetch_all(&mut *ctx.tx)
        .await?
    {
        states.insert(
            r.try_get::<String, _>("id")?,
            r.try_get::<String, _>("state")?,
        );
        tasks.push(Task::from_row(r)?);
    }
    let mut active = HashSet::new();
    let mut employees = Vec::new();
    for r in sqlx::query("SELECT id::text,name,status,allowed_tools,model_routes FROM agents WHERE company_id=$1::text::uuid AND status<>'retired' ORDER BY created_at,id").bind(company).fetch_all(&mut *ctx.tx).await?{
        let a=Agent::from_row(&r)?;
        if r.try_get::<&str,_>("status")?=="active"{active.insert(a.id.clone());}employees.push(a);
    }
    let delivery = delivery::load(ctx, project).await?;
    let policy = runtime_config::policy(&mut ctx.tx, company).await?;
    let started = delivery.started();
    let repo_by_id = |id: Option<&str>| id.and_then(|id| repos.iter().find(|r| r.id == id));
    let with_repo = tasks
        .iter()
        .filter(|t| repo_by_id(t.repo.as_deref()).is_some())
        .collect::<Vec<_>>();
    let ready = with_repo
        .iter()
        .copied()
        .filter(|t| states[&t.id] == "ready")
        .collect::<Vec<_>>();
    let requested=opts.task.as_deref().map(|id|with_repo.iter().copied().find(|t|t.id==id).ok_or(Problem::MissingDetail("The task was not found among this project’s open tasks that name one of its repositories."))).transpose()?;
    let chosen = choice.and_then(|id| tasks.iter().find(|t| t.id == id));
    let chosen_coding = chosen.filter(|t| repo_by_id(t.repo.as_deref()).is_some());
    let follow = chosen_coding.filter(|_| started.is_none() && requested.is_none() && !opts.all);
    let next_task=chosen.map(|t|{
        let why=if follow.is_some(){None}else if started.is_some(){Some("delivery")}else if requested.is_some(){Some("requested")}else if chosen_coding.is_none(){Some(if t.repo.is_some(){"repository_outside_project"}else{"not_coding"})}else{Some("other_work")};
        json!({"taskId":t.id,"title":t.title,"version":version,"followed":follow.is_some(),"notFollowed":why})
    });
    let plain = format!(
        "coding-setup-pairs\n{}\n{project}\n{}",
        ctx.tenant,
        requested.map_or("-", |t| t.id.as_str())
    );
    let personal = format!(
        "coding-setup-next-task\n{}\n{project}\n{}",
        ctx.tenant, ctx.user
    );
    let (scope, other) = if follow.is_some() {
        (&personal, &plain)
    } else {
        (&plain, &personal)
    };
    let resume = opts
        .cursor
        .as_deref()
        .map(|token| match scan::open(app, scope, token) {
            Ok(p)
                if follow.is_some_and(|t| {
                    p.nt.as_deref() != Some(&t.id) || p.nv != version.map(|n| n as usize)
                }) =>
            {
                Ok(scan::Position::default())
            }
            Ok(p) => Ok(p),
            Err(_) if requested.is_none() => {
                scan::open(app, other, token).map(|_| scan::Position::default())
            }
            Err(e) => Err(e),
        })
        .transpose()?;
    let coders = employees.iter().filter(|a| a.coder()).collect::<Vec<_>>();
    let active_coders = coders
        .iter()
        .copied()
        .filter(|a| active.contains(&a.id))
        .collect::<Vec<_>>();
    let mut ordered = ready.clone();
    ordered.sort_by_key(|t| !t.usable);
    if let Some(t) = requested.or(follow) {
        ordered = vec![t]
    }
    let mut search = if started.is_none() && !repos.is_empty() && !active_coders.is_empty() {
        let flat = candidates(&ordered, &active_coders, &policy, true);
        scan::find(
            ctx,
            app.pools.enabled,
            &flat,
            resume,
            &format!("policy v{}", policy["version"]),
            Mode {
                coding: true,
                collect: false,
            },
        )
        .await?
    } else {
        Scan::default()
    };
    if let (Some(next), Some(t)) = (&mut search.next, follow) {
        next.nt = Some(t.id.clone());
        next.nv = version.map(|v| v as usize);
    }
    let pair = search.pair.as_ref();
    let assigned = tasks
        .iter()
        .filter_map(|t| t.assignee.as_ref())
        .collect::<HashSet<_>>();
    let agent = pair
        .map(|p| p.member.agent)
        .or_else(|| {
            active_coders
                .iter()
                .copied()
                .find(|a| a.policy_allows(&policy, true) && assigned.contains(&a.id))
        })
        .or_else(|| {
            active_coders
                .iter()
                .copied()
                .find(|a| a.policy_allows(&policy, true))
        })
        .or_else(|| active_coders.first().copied());
    let task = pair
        .map(|p| p.member.task)
        .or(follow)
        .or_else(|| {
            ready.iter().copied().find(|t| {
                t.usable
                    && t.assignee.is_some()
                    && t.assignee.as_deref() == agent.map(|a| a.id.as_str())
            })
        })
        .or_else(|| ready.iter().copied().find(|t| t.usable))
        .or_else(|| ready.first().copied());
    let (basis, task_info, repo) = if let Some((run, r)) =
        started.and_then(|r| repo_by_id(r["taskRepositoryId"].as_str()).map(|repo| (r, repo)))
    {
        (
            "run",
            Some((s(run, "taskId"), s(run, "taskTitle"))),
            Some(r),
        )
    } else if let Some((src, t)) = requested
        .map(|t| ("requested", t))
        .or_else(|| follow.map(|t| ("next_task", t)))
        .or_else(|| pair.map(|p| ("pair", p.member.task)))
        .or_else(|| task.map(|t| ("ready_task", t)))
        .filter(|_| started.is_none())
    {
        (
            src,
            Some((t.id.as_str(), t.title.as_str())),
            repo_by_id(t.repo.as_deref()),
        )
    } else {
        (
            "project",
            None,
            repos
                .iter()
                .find(|r| r.status == "verified" && r.usable())
                .or_else(|| repos.iter().find(|r| r.status == "verified"))
                .or_else(|| repos.first()),
        )
    };
    let mut steps = catalog::steps(&ctx.role, project, company, &apps, &repos, repo, task_info);
    steps.extend(employee_steps(&ctx.role, company, agent, &coders, &policy));
    let fallback = requested.or(follow).or_else(|| with_repo.first().copied());
    let no_repo = tasks
        .iter()
        .find(|t| states[&t.id] == "ready" && t.repo.is_none())
        .or_else(|| tasks.first());
    steps.push(ready_step(&ReadyChoice {
        role: &ctx.role,
        project,
        started,
        first: &delivery.first,
        repos: &repos,
        task,
        fallback,
        no_repo,
        states: &states,
    }));
    steps.push(
        preview_step(
            ctx,
            company,
            project,
            &policy,
            started,
            &search,
            follow.is_some(),
        )
        .await?,
    );
    let done = steps
        .iter()
        .all(|v| v["state"] == "done" || v["state"] == "not_applicable");
    let runnable = pair.is_some_and(|p| p.count == 0 && p.preview["ready"] == true);
    let next = pair
        .filter(|_| runnable)
        .map(pair_target)
        .unwrap_or_else(|| subject("project", project));
    steps.extend(delivery.steps(&ctx.role, &next));
    let pairing = if let Some(p) = pair {
        let mut info = search.summary(app, scope, false)?;
        info["outcome"] = json!(if runnable { "runnable" } else { "blocked" });
        info["taskId"] = json!(p.member.task.id);
        info["agentId"] = json!(p.member.agent.id);
        info["repositoryId"] = json!(p.member.task.repo);
        info["requestedTaskId"] = json!(requested.map(|t| &t.id));
        info["alternatives"] = json!(
            ready
                .iter()
                .filter(|t| t.id != p.member.task.id)
                .take(20)
                .map(|t| json!({"id":t.id,"title":t.title}))
                .collect::<Vec<_>>()
        );
        info
    } else {
        Value::Null
    };
    Ok(
        json!({"projectId":project,"companyId":company,"steps":steps,"ready":done,"firstSuccessfulRun":first_success,"activation":delivery.activation,"firstCodingRun":delivery.first_view(),"focusTaskId":delivery.focus.as_ref().map(|f|&f.task["id"]),"rescanning":delivery.rescanning(),"repositoryBasis":{"source":basis,"taskId":task_info.map(|(id,_)|id),"taskTitle":task_info.map(|(_,t)|t),"repositoryId":repo.map(|r|&r.id)},"nextTask":next_task,"pairing":pairing,"generatedAt":now()}),
    )
}
fn employee_steps(
    role: &str,
    company: &str,
    agent: Option<&Agent>,
    coders: &[&Agent],
    policy: &Value,
) -> [Value; 2] {
    let company = subject("company", company);
    let Some(a) = agent else {
        let (evidence, label) = if coders.is_empty() {
            ("No active AI employee in this company has the workspace_write tool and a model route.".to_owned(),"Give an AI employee the workspace tools")
        } else {
            (
                format!(
                    "{} {} workspace_write but {} paused.",
                    coders
                        .iter()
                        .map(|a| a.name.as_str())
                        .collect::<Vec<_>>()
                        .join(", "),
                    if coders.len() == 1 { "has" } else { "have" },
                    if coders.len() == 1 { "is" } else { "are" }
                ),
                "Resume an AI employee",
            )
        };
        return [
            step(
                "coding_employee",
                "todo",
                evidence,
                json!({"nextAction":remedy::action(role,"configure_employee",label,company)}),
            ),
            waiting(
                "execution_policy",
                "Needs an AI employee who can change code.",
            ),
        ];
    };
    let first = step(
        "coding_employee",
        "done",
        format!(
            "{} has workspace_write and the model route {}.",
            a.name,
            a.routes.join(", ")
        ),
        json!({"subject":subject("agent",&a.id)}),
    );
    let policy_name = if policy["isDefault"] == true {
        "The default execution policy".into()
    } else {
        format!("Execution policy v{}", policy["version"])
    };
    let second = if a.policy_allows(policy, true) {
        step(
            "execution_policy",
            "done",
            format!(
                "{policy_name} allows workspace_write and {}'s model route.",
                a.name
            ),
            json!({"subject":company}),
        )
    } else {
        let target = if !includes(&policy["allowedTools"], "workspace_write") {
            "workspace_write".into()
        } else if policy["routing"] == "ordered" {
            format!("{}'s preferred model route {}", a.name, a.routes[0])
        } else {
            format!("any of {}'s model routes ({})", a.name, a.routes.join(", "))
        };
        step(
            "execution_policy",
            "todo",
            format!("{policy_name} does not allow {target}."),
            json!({"subject":company,"nextAction":remedy::action(role,"edit_policy","Edit the execution policy",company.clone())}),
        )
    };
    [first, second]
}
struct ReadyChoice<'a> {
    role: &'a str,
    project: &'a str,
    started: Option<&'a Value>,
    first: &'a Value,
    repos: &'a [Repo],
    task: Option<&'a Task>,
    fallback: Option<&'a Task>,
    no_repo: Option<&'a Task>,
    states: &'a HashMap<String, String>,
}
fn ready_step(c: &ReadyChoice<'_>) -> Value {
    let key = "ready_task";
    if let Some(run) = c.started {
        let title = s(run, "taskTitle");
        let evidence = if run["taskId"] == c.first["taskId"] {
            format!("\"{title}\" was ready when its first coding run started.")
        } else {
            format!(
                "\"{title}\" was ready when its coding run started. The first attempt, on \"{}\", is {}.",
                c.first["taskTitle"].as_str().unwrap_or("another task"),
                c.first["taskState"]
                    .as_str()
                    .unwrap_or("cancelled")
                    .replace('_', " ")
            )
        };
        return step(
            key,
            "done",
            evidence,
            json!({"observedAt":run["createdAt"],"subject":subject("task",s(run,"taskId"))}),
        );
    }
    if c.repos.is_empty() {
        return waiting(key, "Needs a registered repository.");
    }
    if let Some(t) = c.task.filter(|t| c.states[&t.id] == "ready") {
        return step(
            key,
            "done",
            format!(
                "\"{}\" is ready and changes {}.",
                t.title,
                t.repo_name.as_deref().unwrap_or("its repository")
            ),
            json!({"subject":subject("task",&t.id)}),
        );
    }
    let (evidence, kind, label, target) = if let Some(t) = c.fallback {
        (
            format!(
                "\"{}\" changes {} but is {}.",
                t.title,
                t.repo_name.as_deref().unwrap_or("its repository"),
                c.states[&t.id].replace('_', " ")
            ),
            "prepare_task",
            "Move the task to ready",
            subject("task", &t.id),
        )
    } else if let Some(t) = c.no_repo {
        (
            format!("No open task names a repository; \"{}\" has none.", t.title),
            "prepare_task",
            "Attach the repository to a task",
            subject("task", &t.id),
        )
    } else {
        (
            "This project has no open tasks.".into(),
            "create_task",
            "Create a task that names the repository",
            subject("project", c.project),
        )
    };
    step(
        key,
        "todo",
        evidence,
        json!({"subject":c.fallback.map(|t|subject("task",&t.id)),"nextAction":remedy::action(c.role,kind,label,target)}),
    )
}
fn pair_target(p: &Pair<'_>) -> Value {
    let mut target = json!({"type":"task","id":p.member.task.id,"agentId":p.member.agent.id});
    if let Some(repo) = &p.member.task.repo {
        target["repositoryId"] = json!(repo);
    }
    target
}
async fn preview_step(
    ctx: &mut TenantScope,
    company: &str,
    project: &str,
    policy: &Value,
    started: Option<&Value>,
    search: &Scan<'_>,
    follow: bool,
) -> Result<Value, Problem> {
    let key = "run_preview";
    if let Some(run) = started {
        return Ok(step(
            key,
            "done",
            format!(
                "The checks passed and {}'s coding run started on \"{}\".",
                s(run, "agentName"),
                s(run, "taskTitle")
            ),
            json!({"observedAt":run["createdAt"],"subject":subject("run",s(run,"id"))}),
        ));
    }
    let Some(p) = &search.pair else {
        return Ok(waiting(
            key,
            "Needs a ready task and an AI employee who can change code.",
        ));
    };
    let a = p.member.agent;
    let t = p.member.task;
    let runnable = p.count == 0 && p.preview["ready"] == true;
    let mut searched = if search.restarted {
        " The tasks or employees changed since the last page, so this is a fresh scan.".to_owned()
    } else {
        String::new()
    };
    if runnable && search.checked > 1 {
        searched += &format!(
            " Checked {} task and employee pairs to find one that can start.",
            search.checked
        );
    }
    if !runnable {
        if search.next.is_some() {
            searched += &format!(
                " Judged {} of {} task and employee pairs ({} run {}) and none can start yet; check more pairs, or choose another task to check it.",
                search.judged,
                search.candidates,
                search.checked,
                if search.checked == 1 {
                    "preview"
                } else {
                    "previews"
                }
            );
        } else if search.candidates > 1 {
            searched += &format!(
                " None of the {} task and employee pairs can start now; this one has the fewest blockers.",
                search.candidates
            );
        }
        if follow {
            searched += " This is the project’s Next task; look for other work to check the other ready tasks.";
        }
    }
    let (state, text, action) = if runnable {
        let list = |k: &str| {
            p.preview[k]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ")
        };
        (
            "done",
            format!(
                "{} can start on \"{}\" in {} with {} on {}.",
                a.name,
                t.title,
                t.repo_name.as_deref().unwrap_or("its repository"),
                list("effectiveTools"),
                list("modelRoutes")
            ),
            remedy::action(
                &ctx.role,
                "start_run",
                &format!("Start {}'s coding run", a.name),
                pair_target(p),
            ),
        )
    } else {
        let mut item = json!({});
        remedy::add(ctx, &mut item, p, company, project, policy).await?;
        let reasons = p.blocking();
        let text = if reasons.is_empty() {
            format!(
                "A run of {} on \"{}\" would not have workspace_write.",
                a.name, t.title
            )
        } else {
            reasons
                .iter()
                .map(|v| s(v, "message"))
                .collect::<Vec<_>>()
                .join(" ")
        };
        ("todo", text, item["remedy"].take())
    };
    Ok(step(
        key,
        state,
        text + &searched,
        json!({"subject":subject("task",&t.id),"nextAction":action}),
    ))
}
