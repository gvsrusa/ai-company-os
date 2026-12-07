use super::*;
use readiness::routes::{dollars, endpoint_alias, paid_routes, spend_limit};

#[derive(Default)]
struct Trail {
    objective_version: i32,
    project_version: Option<i32>,
    agent_version: Option<i32>,
    policy_version: Option<i64>,
    execution: Option<&'static str>,
    pool: Value,
    routes: Vec<Value>,
    limits: Value,
    spend: Value,
    remedy: Option<String>,
}

impl Trail {
    fn refuse(&mut self, code: &'static str, detail: String, remedy: impl AsRef<str>) -> Problem {
        let remedy = remedy.as_ref();
        self.remedy = Some(remedy.to_owned());
        let message = format!("{detail} {remedy}");
        if code == "pool_offline" {
            Problem::PoolOffline(message)
        } else {
            Problem::PlanConflict(code, message)
        }
    }
}

async fn planner_pool(
    tx: &mut Tx,
    enabled: bool,
    id: &str,
    planner: &str,
    trail: &mut Trail,
) -> Result<String, Problem> {
    if !enabled {
        return Err(trail.refuse("conflict",format!("{planner} runs on a private worker pool, and private worker pools are disabled on this deployment (WORKER_POOLS_ENABLED is not true)."),"Choose a planner on the platform worker, or enable private worker pools."));
    }
    let pool: Option<(String, String)> =
        sqlx::query_as("SELECT name,status FROM worker_pools WHERE id=$1::text::uuid")
            .bind(id)
            .fetch_optional(&mut **tx)
            .await?;
    if let Some((name, _)) = &pool {
        trail.pool = json!({"id":id,"name":name});
    }
    let Some((name, _)) = pool.filter(|(_, status)| status == "active") else {
        return Err(trail.refuse(
            "conflict",
            format!("{planner} runs on a private worker pool that was revoked;"),
            "assign another pool or the platform worker to plan.",
        ));
    };
    let pool::Availability {
        required,
        observed,
        supported,
    } = pool::feature_availability(tx, id, "plan_call").await?;
    if observed.is_empty() {
        let remedy =
            format!("Start a worker of the pool ({required} or later), then draft the plan again.");
        return Err(trail.refuse("pool_offline", format!("No worker of the private worker pool \"{name}\" has been seen recently, and {planner} plans there."),remedy));
    }
    if !supported {
        return Err(trail.refuse("pool_worker_outdated", format!("The workers of the private worker pool \"{name}\" cannot make a planning call: {planner} plans there, which needs {required} or later (running now: {}).",observed.join(", ")),"Upgrade a worker of the pool, then draft the plan again."));
    }
    Ok(name)
}

async fn pool_routes(tx: &mut Tx, company: &str, routes: &[String]) -> Result<Vec<Value>, Problem> {
    let aliases: Vec<_> = routes.iter().filter_map(|r| endpoint_alias(r)).collect();
    let endpoints: HashMap<String, Option<String>>=sqlx::query_as("SELECT alias,credential_ref FROM model_endpoints WHERE company_id=$1::text::uuid AND alias=ANY($2)")
        .bind(company).bind(aliases).fetch_all(&mut **tx).await?.into_iter().collect();
    Ok(routes.iter().map(|route|{
        let (state,note)=match endpoint_alias(route){
            None => ("usable","Resolved by the private worker from its own configuration.".to_owned()),
            Some(alias)=>match endpoints.get(alias) {
                None => ("unavailable",format!("No model endpoint \"{alias}\" is configured for this company.")),
                Some(None)=>("usable",format!("The endpoint \"{alias}\" needs no credential.")),
                Some(Some(r)) if r.strip_prefix("vault:").is_some_and(integration_input::valid_secret_name) =>
                    ("skipped",format!("The endpoint \"{alias}\" uses {r}, a secret-store credential that is never sent to a private worker pool.")),
                Some(Some(r))=>("usable",format!("The pool's host must set {}; the platform cannot see whether it does.",r.strip_prefix("env:").unwrap_or(r))),
            }
        };
        json!({"route":route,"state":state,"note":note})
    }).collect())
}

pub(super) struct Snapshot {
    pub objective: PgRow,
    pub project_name: String,
    /// ADR-0217: the project and policy revisions the verdict was read from.
    pub project_version: i32,
    pub policy_version: i64,
    pub agent: PgRow,
    pub routes: Vec<String>,
    pub limits: Value,
}

pub(super) async fn for_create(
    tx: &mut Tx,
    enabled: bool,
    objective: &str,
    project: &str,
    agent: &str,
) -> Result<Snapshot, Problem> {
    assess(
        tx,
        enabled,
        objective,
        project,
        agent,
        &mut Trail::default(),
        true,
    )
    .await
}

async fn assess(
    tx: &mut Tx,
    enabled: bool,
    objective: &str,
    project: &str,
    agent: &str,
    trail: &mut Trail,
    lock: bool,
) -> Result<Snapshot, Problem> {
    macro_rules! scoped_query {
        ($query:literal) => {
            if lock {
                concat!($query, " FOR SHARE")
            } else {
                $query
            }
        };
    }
    let o=sqlx::query(scoped_query!("SELECT id::text,title,description,version,status,company_id::text FROM objectives WHERE id=$1::text::uuid"))
        .bind(objective)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    trail.objective_version = o.try_get("version")?;
    let company: &str = o.try_get("company_id")?;
    let (name, status, project_version): (String, String, i32) = sqlx::query_as(scoped_query!("SELECT name,status,version FROM projects WHERE id=$1::text::uuid AND company_id=$2::text::uuid AND objective_id=$3::text::uuid"))
        .bind(project)
        .bind(company)
        .bind(objective)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::MissingDetail(
            "The project was not found among the projects linked to this objective.",
        ))?;
    trail.project_version = Some(project_version);
    let objective_status: &str = o.try_get("status")?;
    if matches!(objective_status, "achieved" | "abandoned") {
        return Err(trail.refuse(
            "plan_scope_unavailable",
            format!("The objective is {objective_status}, so no plan can be drafted for it."),
            "Draft plans for an open objective.",
        ));
    }
    if status == "archived" {
        return Err(trail.refuse(
            "plan_scope_unavailable",
            format!("{name} is archived, so no plan can be drafted for it."),
            "Restore the project, or choose another linked project.",
        ));
    }
    let a = readiness::employee(tx, company, agent, false)
        .await?
        .ok_or(Problem::MissingDetail(
            "The agent was not found in this company.",
        ))?;
    let planner: &str = a.try_get("name")?;
    let status: &str = a.try_get("status")?;
    let pool: Option<&str> = a.try_get("worker_pool_id")?;
    trail.agent_version = Some(a.try_get("version")?);
    trail.execution = Some(if pool.is_some() { "pool" } else { "platform" });
    if status != "active" {
        return Err(trail.refuse(
            "conflict",
            format!("{planner} is {status} and cannot plan."),
            "Resume the employee on AI employees, or choose another planner.",
        ));
    }
    let pool = match pool {
        Some(id) => Some(planner_pool(tx, enabled, id, planner, trail).await?),
        None => None,
    };
    let policy = runtime_config::policy(tx, company).await?;
    let policy_version = policy["version"].as_i64().ok_or(Problem::Internal)?;
    trail.policy_version = Some(policy_version);
    let limits = json!({"maxTotalTokens":policy["maxTotalTokens"],"maxCostMicros":policy["maxCostMicros"],"maxDurationSeconds":policy["maxDurationSeconds"]});
    trail.limits = limits.clone();
    let routes: Vec<String> = a.try_get("model_routes")?;
    let permitted = policy["allowedModelRoutes"]
        .as_array()
        .ok_or(Problem::Internal)?;
    let allowed: Vec<_> = routes
        .iter()
        .filter(|r| permitted.iter().any(|p| p.as_str() == Some(r)))
        .cloned()
        .collect();
    let ordered = policy["routing"] == "ordered";
    if allowed.is_empty() || (ordered && allowed.first() != routes.first()) {
        let subject = if ordered {
            format!("route {} is", routes.first().map_or("", String::as_str))
        } else {
            "routes are".into()
        };
        return Err(trail.refuse(
            "conflict",
            format!("{planner}'s model {subject} not allowed by the company execution policy."),
            "Allow the route in the execution policy, or change the employee’s model routes.",
        ));
    }
    if let Some(name) = pool {
        trail.routes = pool_routes(tx, company, &allowed).await?;
        let first = trail.routes.iter().find(|r| r["state"] != "skipped");
        match first {
            None => return Err(trail.refuse("plan_route_unavailable",format!("Every model route {planner} may use on the private worker pool \"{name}\" has a secret-store credential, which a pool is never sent, so its planning call could not be made."),"Point the model endpoint at an env: credential that the pool host sets, or plan with a platform employee.")),
            Some(r) if r["state"]=="unavailable" => return Err(trail.refuse("plan_route_unavailable",format!("Model route {} of {planner} cannot be used on the private worker pool \"{name}\": {}",r["route"].as_str().ok_or(Problem::Internal)?,r["note"].as_str().ok_or(Problem::Internal)?),"Add the model endpoint for the route, or change the employee’s model routes.")),
            _=>{}
        }
    } else {
        trail.routes = allowed
            .iter()
            .map(|r| json!({"route":r,"state":"usable","note":null}))
            .collect();
    }
    if let Some(row) = spend_limit(tx, project).await? {
        let limit: i64 = row.try_get("limit_micros")?;
        let settled: i64 = row.try_get("settled")?;
        let held: i64 = row.try_get("held")?;
        trail.spend = json!({"month":row.try_get::<&str, _>("month")?,"limitMicros":limit,"remainingMicros":(limit - settled - held).max(0)});
        if limit - settled - held <= 0
            && paid_routes(tx, company, &allowed).await?.len() == allowed.len()
        {
            return Err(Problem::PlanConflict(
                "project_spend_limit_exceeded",
                format!(
                    "This project's hard spend limit of {} for {} is used up ({} settled, {} held), and every model this planner may use is paid ({}). No plan draft was created and no model was called. Raise the limit on the Usage page, wait for the next month, or plan with a free model.",
                    dollars(limit),
                    row.try_get::<&str, _>("month")?,
                    dollars(settled),
                    dollars(held),
                    allowed.join(", ")
                ),
            ));
        }
    }
    Ok(Snapshot {
        objective: o,
        project_name: name,
        project_version,
        policy_version,
        agent: a,
        routes: allowed,
        limits,
    })
}

pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result=async{
        let mut ctx=scope(&app,&headers,None,"task.write").await?;
        sqlx::query("SET TRANSACTION READ ONLY").execute(&mut *ctx.tx).await?;
        let key=uuid_param("objectiveId",&key)?;
        let fields=query::fields(raw.as_deref().unwrap_or_default());
        let mut errors=vec![];
        let project=query::uuid(&fields,"projectId",&mut errors);
        let agent=query::uuid(&fields,"agentId",&mut errors);
        input::check_keys(&fields,&["projectId","agentId"],&mut errors);
        if !errors.is_empty(){return Err(input::invalid(errors));}
        let project=project.ok_or(Problem::Internal)?;
        let agent=agent.ok_or(Problem::Internal)?;
        let mut trail=Trail::default();
        let (blocking,signed)=match assess(&mut ctx.tx,app.pools.enabled,&key,project,agent,&mut trail,false).await{
            // ADR-0217: an eligible verdict carries the basis a Cowork draft is created against,
            // signed for this caller and selection.
            Ok(snapshot)=>{
                let binding=basis::Binding{tenant:&ctx.tenant,user:&ctx.user,objective:&key,project,agent};
                (Value::Null,basis::sign(&app,&binding,&basis::of(&snapshot)?))
            }
            Err(e @ (Problem::PoolOffline(_) | Problem::PlanConflict(..)))=>{
                let (_,code,message)=e.description();
                (json!({"code":code,"message":message,"remedy":trail.remedy}),Value::Null)
            }
            Err(e)=>return Err(e)
        };
        ctx.tx.commit().await?;
        Ok::<_,Problem>(Entity(json!({"objectiveId":key,"objectiveVersion":trail.objective_version,"projectId":project,"agentId":agent,
        "agentVersion":trail.agent_version,"execution":trail.execution,"workerPool":trail.pool,"routes":trail.routes,"eligible":blocking.is_null(),"blocking":blocking,
        "projectVersion":trail.project_version,"policyVersion":trail.policy_version,"limits":trail.limits,"projectSpend":trail.spend,"basis":signed})).into_response())
    }.await;
    result.unwrap_or_else(|e| e.response(&id))
}
