use super::*;
use crate::resources::{collation::COLLATOR, project_insights::blocker_impact};
pub(in crate::resources::readiness) async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &company, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|e| e.response(&id))
}
fn view(p: &Pair<'_>, impact: &Value) -> Value {
    let mut obj = pair_view(p);
    let task = &impact["blocker"]["task"];
    obj["projectId"] = task["projectId"].clone();
    obj["projectName"] = task["projectName"].clone();
    for key in [
        "soleBlockerTasks",
        "soleBlocker",
        "directTasks",
        "downstreamTasks",
        "partial",
    ] {
        obj[key] = impact[key].clone();
    }
    obj
}
async fn read(
    app: &App,
    headers: &HeaderMap,
    company: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let (cursor, _) = parameters(raw, false)?;
    let company = uuid_param("companyId", company)?;
    let graph = blocker_impact::read(&mut ctx, &company).await?;
    let by_id = graph["items"]
        .as_array()
        .ok_or(Problem::Internal)?
        .iter()
        .filter(|item| item["blocker"]["kind"] == "task")
        .map(|item| {
            item["blocker"]["task"]["id"]
                .as_str()
                .map(|s| (s, item))
                .ok_or(Problem::Internal)
        })
        .collect::<Result<HashMap<_, _>, _>>()?;
    let ids = by_id.keys().copied().collect::<Vec<_>>();
    let mut ranked = sqlx::query(include_str!("blockers.sql"))
        .bind(&company)
        .bind(ids)
        .fetch_all(&mut *ctx.tx)
        .await?
        .into_iter()
        .map(Task::from_row)
        .collect::<Result<Vec<_>, _>>()?;
    ranked.sort_by(|a, b| {
        let (left, right) = (by_id[a.id.as_str()], by_id[b.id.as_str()]);
        for k in ["soleBlockerTasks", "downstreamTasks", "directTasks"] {
            let order = right[k].as_i64().cmp(&left[k].as_i64());
            if !order.is_eq() {
                return order;
            }
        }
        COLLATOR
            .compare(
                left["blocker"]["task"]["title"].as_str().unwrap_or(""),
                right["blocker"]["task"]["title"].as_str().unwrap_or(""),
            )
            .then_with(|| a.id.cmp(&b.id))
    });
    let agents = employees(&mut ctx.tx, &company).await?;
    let coders = agents.iter().filter(|a| a.coder()).collect::<Vec<_>>();
    let list = format!("runnable-blockers\n{}\n{company}", ctx.tenant);
    let resume = cursor
        .as_deref()
        .map(|t| scan::open(app, &list, t))
        .transpose()?;
    let policy = runtime_config::policy(&mut ctx.tx, &company).await?;
    let tasks = ranked.iter().filter(|t| !t.authorized).collect::<Vec<_>>();
    let empty = if by_id.is_empty() {
        Some("no_blocking_task")
    } else if tasks.is_empty() {
        Some("no_ready_coding_blocker")
    } else if coders.is_empty() {
        Some("no_coding_employee")
    } else {
        None
    };
    let search = if empty.is_some() {
        Scan::default()
    } else {
        let flat = candidates(&tasks, &coders, &policy, true);
        scan::find(
            &mut ctx,
            app.pools.enabled,
            &flat,
            resume,
            &format!("policy v{}", policy["version"]),
            Mode {
                collect: true,
                coding: true,
            },
        )
        .await?
    };
    let mut items = Vec::new();
    for pair in &search.found {
        let mut item = view(pair, by_id[pair.member.task.id.as_str()]);
        add_start(&mut item, pair, &ctx.role);
        items.push(item);
    }
    let mut closest = Value::Null;
    if items.is_empty()
        && let Some(pair) = &search.pair
    {
        let impact = by_id[pair.member.task.id.as_str()];
        let project = impact["blocker"]["task"]["projectId"]
            .as_str()
            .ok_or(Problem::Internal)?;
        closest = view(pair, impact);
        remedy::add(&mut ctx, &mut closest, pair, &company, project, &policy).await?;
    }
    ctx.tx.commit().await?;
    Ok(Entity(json!({"companyId":company,"items":items,"closest":closest,"emptyReason":empty,"blockingTasks":by_id.len(),"readyCodingBlockers":ranked.len(),
        "authorized":ranked.iter().filter(|t|t.authorized).take(20).map(|t|json!({"id":t.id,"title":by_id[t.id.as_str()]["blocker"]["task"]["title"]})).collect::<Vec<_>>(),
        "scan":search.summary(app,&list,false)?,"graphPartial":graph["partial"],"partial":graph["partial"]==true || search.next.is_some(),"generatedAt":now()})).into_response())
}
