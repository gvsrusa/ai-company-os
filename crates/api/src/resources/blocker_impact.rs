use super::*;
use crate::resources::{TenantScope, collation::COLLATOR, ensure_company};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
struct Graph {
    tasks: HashMap<String, Value>,
    requests: HashMap<String, Value>,
    // These keys retain first-edge order for equally ranked blockers.
    keys: Vec<(bool, String)>,
    direct: HashMap<(bool, String), Vec<String>>,
    dependents: HashMap<String, Vec<String>>,
    holds: HashMap<String, usize>,
}
impl Graph {
    fn hold(&mut self, request: bool, blocker: &str, waiting: &str) {
        let key = (request, blocker.into());
        let list = self.direct.entry(key.clone()).or_insert_with(|| {
            self.keys.push(key);
            Vec::new()
        });
        // A dependency edge and a request link are each unique for a given pair.
        list.push(waiting.into());
        *self.holds.entry(waiting.into()).or_default() += 1;
    }
    fn task(&self, id: &str) -> Result<&Value, Problem> {
        self.tasks.get(id).ok_or(Problem::Internal)
    }
    fn items(&self, capped: bool) -> Result<Vec<Value>, Problem> {
        let mut items = Vec::new();
        for key in &self.keys {
            let (request, blocker) = key;
            let first = &self.direct[key];
            let mut seen = HashSet::new();
            let mut order = Vec::new();
            for id in first {
                if (*request || id != blocker) && seen.insert(id.as_str()) {
                    order.push(id.as_str());
                }
            }
            let direct = order.len();
            let mut partial = capped;
            let mut start = 0;
            for depth in 1..=10 {
                let end = order.len();
                if start == end {
                    break;
                }
                for i in start..end {
                    for w in self.dependents.get(order[i]).into_iter().flatten() {
                        if (!*request && w == blocker) || seen.contains(w.as_str()) {
                            continue;
                        }
                        if depth == 10 || seen.len() >= 1000 {
                            partial = true;
                            continue;
                        }
                        seen.insert(w);
                        order.push(w);
                    }
                }
                start = end;
            }
            let mut projects = Vec::new();
            let mut ids = HashSet::new();
            let mut downstream = Vec::new();
            for id in &order {
                let t = self.task(id)?;
                if ids.insert(t["projectId"].as_str().ok_or(Problem::Internal)?) {
                    projects.push(json!({"id":t["projectId"],"name":t["projectName"]}));
                }
                if downstream.len() < 50 {
                    downstream.push(task_ref(t));
                }
            }
            let sole: Vec<_> = first
                .iter()
                .filter(|id| self.holds.get(*id) == Some(&1))
                .collect();
            let sole_refs = sole
                .iter()
                .take(50)
                .map(|id| Ok(task_ref(self.task(id)?)))
                .collect::<Result<Vec<_>, Problem>>()?;
            let mut item = if *request {
                self.requests.get(blocker).ok_or(Problem::Internal)?.clone()
            } else {
                let t = self.task(blocker)?;
                let title = t["title"].as_str().ok_or(Problem::Internal)?;
                let state = t["state"].as_str().ok_or(Problem::Internal)?;
                let (action, owner) = match state {
                    "in_review" => (
                        format!("Review and accept \"{title}\"."),
                        t["reviewer"]
                            .as_str()
                            .map(|id| json!({"type":"user","userId":id})),
                    ),
                    "failed" => (format!("Retry or rework \"{title}\", which failed."), None),
                    _ => (
                        format!("Finish \"{title}\" ({}).", state.replace('_', " ")),
                        None,
                    ),
                };
                let mut descriptor = task_ref(t);
                descriptor["projectName"] = t["projectName"].clone();
                json!({"blocker":{"kind":"task","task":descriptor},"nextAction":action,"owner":owner.unwrap_or_else(||json!({"type":"project","projectId":t["projectId"],"projectName":t["projectName"]}))})
            };
            item["directTasks"] = json!(direct);
            item["downstreamTasks"] = json!(order.len());
            item["downstream"] = json!(downstream);
            item["projects"] = json!(projects);
            item["soleBlockerTasks"] = json!(sole.len());
            item["soleBlocker"] = json!(sole_refs);
            item["partial"] = json!(partial);
            items.push(item);
        }
        items.sort_by(|a, b| {
            for k in ["downstreamTasks", "soleBlockerTasks", "directTasks"] {
                let order = b[k].as_u64().cmp(&a[k].as_u64());
                if !order.is_eq() {
                    return order;
                }
            }
            COLLATOR.compare(title(a), title(b))
        });
        Ok(items)
    }
}
fn task_ref(t: &Value) -> Value {
    json!({"id":t["id"],"title":t["title"],"state":t["state"],"projectId":t["projectId"]})
}
fn title(item: &Value) -> &str {
    let b = &item["blocker"];
    b["task"]["title"]
        .as_str()
        .or_else(|| b["request"]["title"].as_str())
        .unwrap_or("")
}

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let company = uuid_param("companyId", &company)?;
        let dto = read(&mut ctx, &company).await?;
        ctx.tx.commit().await?;
        Ok(Entity(dto).into_response())
    }
    .await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}
pub(in crate::resources) async fn read(
    ctx: &mut TenantScope,
    company: &str,
) -> Result<Value, Problem> {
    ensure_company(&mut ctx.tx, company).await?;
    let mut edges:Vec<(String,String)>=sqlx::query_as("SELECT d.task_id::text,d.depends_on_task_id::text FROM task_dependencies d
        JOIN tasks w ON w.id=d.task_id JOIN tasks u ON u.id=d.depends_on_task_id
        WHERE d.company_id=$1::text::uuid AND w.state NOT IN ('accepted','cancelled') AND u.state NOT IN ('accepted','cancelled') ORDER BY d.created_at LIMIT 20001")
        .bind(company).fetch_all(&mut *ctx.tx).await?;
    let capped = edges.len() > 20000;
    edges.truncate(20000);
    let links = sqlx::query(include_str!("dashboard/impact_requests.sql"))
        .bind(company)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let mut managed = HashSet::new();
    let mut graph = Graph::default();
    let mut ids: HashSet<&str> = HashSet::new();
    for (waiting, on) in &edges {
        ids.insert(waiting);
        ids.insert(on);
    }
    for r in &links {
        let w: &str = r.try_get("waiting")?;
        ids.insert(w);
        if let Some(on) = r.try_get::<Option<&str>, _>("provider_task")? {
            managed.insert((w, on));
        }
    }
    let tasks:Vec<(String,String)>=sqlx::query_as("SELECT t.id::text,json_build_object('id',t.id,'title',t.title,'state',t.state,'reviewer',t.reviewer_user_id,'projectId',t.project_id,'projectName',p.name)::text
       FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=ANY($1::text[]::uuid[])")
        .bind(ids.into_iter().collect::<Vec<_>>()).fetch_all(&mut *ctx.tx).await?;
    for (id, raw) in tasks {
        graph.tasks.insert(
            id,
            serde_json::from_str(&raw).map_err(|_| Problem::Internal)?,
        );
    }
    for (waiting, on) in &edges {
        graph
            .dependents
            .entry(on.clone())
            .or_default()
            .push(waiting.clone());
        if !managed.contains(&(waiting.as_str(), on.as_str())) {
            graph.hold(false, on, waiting);
        }
    }
    for r in &links {
        let id: &str = r.try_get("id")?;
        graph.hold(true, id, r.try_get("waiting")?);
        graph.requests.insert(
            id.into(),
            serde_json::from_str(r.try_get("body")?).map_err(|_| Problem::Internal)?,
        );
    }
    let items = graph.items(capped)?;
    let partial = capped || items.iter().any(|i| i["partial"] == true);
    Ok(
        json!({"companyId":company,"items":items,"partial":partial,"generatedAt":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis,true)}),
    )
}
