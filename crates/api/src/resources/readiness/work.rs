//! Read-only discovery of a runnable task and employee.
pub(super) mod blockers;
pub(super) mod next;
mod remedy;
mod scan;
pub(super) mod setup;
use super::*;
use scan::{Candidate, Mode, Pair, Scan};

fn includes(list: &Value, s: &str) -> bool {
    list.as_array().is_some_and(|a| a.iter().any(|v| v == s))
}
fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
struct Task {
    id: String,
    title: String,
    version: i32,
    repo: Option<String>,
    repo_name: Option<String>,
    assignee: Option<String>,
    usable: bool,
    authorized: bool,
}
impl Task {
    fn from_row(r: PgRow) -> Result<Self, Problem> {
        Ok(Self {
            id: r.try_get("id")?,
            title: r.try_get("title")?,
            version: r.try_get("version")?,
            repo: r.try_get("repository_id")?,
            repo_name: r.try_get("repo_name")?,
            assignee: r.try_get("assignee_agent_id")?,
            usable: r.try_get("usable")?,
            authorized: r.try_get("authorized")?,
        })
    }
    fn view(&self) -> Value {
        json!({"id":self.id,"title":self.title,"version":self.version})
    }
}
struct Agent {
    id: String,
    name: String,
    tools: Vec<String>,
    routes: Vec<String>,
}
impl Agent {
    fn from_row(r: &PgRow) -> Result<Self, Problem> {
        Ok(Self {
            id: r.try_get("id")?,
            name: r.try_get("name")?,
            tools: r.try_get("allowed_tools")?,
            routes: r.try_get("model_routes")?,
        })
    }
    fn view(&self) -> Value {
        json!({"id":self.id,"name":self.name})
    }
    fn coder(&self) -> bool {
        self.tools.iter().any(|t| t == "workspace_write") && !self.routes.is_empty()
    }
    fn policy_allows(&self, policy: &Value, coding: bool) -> bool {
        (!coding || includes(&policy["allowedTools"], "workspace_write"))
            && if policy["routing"] == "ordered" {
                self.routes
                    .first()
                    .is_some_and(|m| includes(&policy["allowedModelRoutes"], m))
            } else {
                self.routes
                    .iter()
                    .any(|m| includes(&policy["allowedModelRoutes"], m))
            }
    }
}
async fn employees(tx: &mut Tx, company: &str) -> Result<Vec<Agent>, Problem> {
    sqlx::query("SELECT id::text,name,allowed_tools,model_routes FROM agents WHERE company_id=$1::text::uuid AND status='active' ORDER BY created_at,id")
        .bind(company).fetch_all(&mut **tx).await?.into_iter().map(|r|Agent::from_row(&r)).collect()
}
fn candidates<'a>(
    tasks: &[&'a Task],
    employees: &[&'a Agent],
    policy: &Value,
    coding: bool,
) -> Vec<Candidate<'a>> {
    let mut flat = Vec::new();
    for &task in tasks {
        let mut order = employees.to_vec();
        order.sort_by_key(|a| {
            if task.assignee.as_ref() == Some(&a.id) {
                0
            } else if a.policy_allows(policy, coding) {
                1
            } else {
                2
            }
        });
        flat.extend(order.into_iter().map(|agent| Candidate { task, agent }));
    }
    flat
}
fn pair_view(pair: &Pair<'_>) -> Value {
    let p = &pair.preview;
    let t = pair.member.task;
    let pool = &p["workerPool"];
    json!({"task":t.view(),"agent":pair.member.agent.view(),"repository":{"id":t.repo,"name":t.repo_name},"workerPool":(!pool.is_null()).then(||json!({"id":pool["id"],"name":pool["name"]})),"modelRoutes":p["modelRoutes"],"effectiveTools":p["effectiveTools"]})
}
fn add_start(view: &mut Value, pair: &Pair<'_>, role: &str) {
    let ok = aicos_authz::can(role, "run.start");
    view["startPermitted"] = json!(ok);
    view["startLabel"] = json!(if ok {
        format!("Open {}'s run preview", pair.member.agent.name)
    } else {
        format!("{} can start a run", remedy::who("run.start"))
    });
}
fn cursor_token(
    fields: &serde_json::Map<String, Value>,
    errors: &mut Vec<Value>,
) -> Option<String> {
    fields.get("cursor").and_then(|v| {
        let Some(s) = v.as_str() else {
            errors.push(crate::tenants::issue(
                "cursor",
                "Invalid input: expected string, received array",
            ));
            return None;
        };
        if s.is_empty() {
            errors.push(crate::tenants::issue(
                "cursor",
                "Too small: expected string to have >=1 characters",
            ));
        }
        if s.encode_utf16().count() > 4096 {
            errors.push(crate::tenants::issue(
                "cursor",
                "Too big: expected string to have <=4096 characters",
            ));
        }
        Some(s.to_owned())
    })
}
fn parameters(raw: &str, allow_find: bool) -> Result<(Option<String>, bool), Problem> {
    let fields = query::fields(raw);
    let mut errors = Vec::new();
    let token = cursor_token(&fields, &mut errors);
    let keys: &[&str] = if allow_find {
        &["cursor", "find"]
    } else {
        &["cursor"]
    };
    let find = allow_find && fields.contains_key("find");
    if find && fields["find"] != "employee" {
        errors.push(crate::tenants::issue(
            "find",
            r#"Invalid input: expected "employee""#,
        ));
    }
    input::check_keys(&fields, keys, &mut errors);
    if errors.is_empty() {
        Ok((token, find))
    } else {
        Err(input::invalid(errors))
    }
}
pub(super) async fn runnable(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    runnable_page(&app, &headers, &project, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn runnable_page(
    app: &App,
    headers: &HeaderMap,
    project: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let (token, _) = parameters(raw, false)?;
    let project = uuid_param("projectId", project)?;
    let company: String =
        sqlx::query_scalar("SELECT company_id::text FROM projects WHERE id=$1::text::uuid")
            .bind(&project)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    let has_repos:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM repositories r JOIN applications a ON a.id=r.application_id WHERE a.owning_project_id=$1::text::uuid)").bind(&project).fetch_one(&mut *ctx.tx).await?;
    let tasks = sqlx::query(include_str!("work/tasks.sql"))
        .bind(&project)
        .fetch_all(&mut *ctx.tx)
        .await?
        .into_iter()
        .map(Task::from_row)
        .collect::<Result<Vec<_>, _>>()?;
    let emps = employees(&mut ctx.tx, &company).await?;
    let list = format!("runnable-work\n{}\n{project}", ctx.tenant);
    let resume = token
        .as_deref()
        .map(|t| scan::open(app, &list, t))
        .transpose()?;
    let policy = runtime_config::policy(&mut ctx.tx, &company).await?;
    let coders = emps.iter().filter(|a| a.coder()).collect::<Vec<_>>();
    let mut open = tasks.iter().filter(|t| !t.authorized).collect::<Vec<_>>();
    open.sort_by_key(|t| !t.usable);
    let empty = if !has_repos {
        Some("no_repository")
    } else if open.is_empty() {
        Some("no_ready_task")
    } else if coders.is_empty() {
        Some("no_coding_employee")
    } else {
        None
    };
    let search = if empty.is_some() {
        Scan::default()
    } else {
        let flat = candidates(&open, &coders, &policy, true);
        scan::find(
            &mut ctx,
            app.pools.enabled,
            &flat,
            resume,
            &format!("policy v{}", policy["version"]),
            Mode {
                collect: false,
                coding: true,
            },
        )
        .await?
    };
    let (mut matched, mut best) = (Value::Null, Value::Null);
    if let Some(pair) = &search.pair {
        let mut view = pair_view(pair);
        if pair.count == 0 && pair.preview["ready"] == true {
            add_start(&mut view, pair, &ctx.role);
            matched = view;
        } else {
            remedy::add(&mut ctx, &mut view, pair, &company, &project, &policy).await?;
            best = view;
        }
    }
    let outcome = if !matched.is_null() {
        "runnable"
    } else if !best.is_null() {
        "blocked"
    } else {
        "none"
    };
    ctx.tx.commit().await?;
    Ok(Entity(json!({"projectId":project,"companyId":company,"outcome":outcome,"match":matched,"best":best,"emptyReason":empty,"readyCodingTasks":tasks.len(),"authorized":tasks.iter().filter(|t|t.authorized).take(20).map(|t|json!({"id":t.id,"title":t.title})).collect::<Vec<_>>(),"scan":search.summary(app,&list,true)?,"generatedAt":now()})).into_response())
}
