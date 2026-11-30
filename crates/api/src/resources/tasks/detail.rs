use super::*;
use axum::http::header::ETAG;

pub(super) async fn rows(
    tx: &mut Tx,
    key: &str,
    query: &'static str,
) -> Result<Vec<Value>, Problem> {
    let rows: Vec<String> = sqlx::query_scalar(query)
        .bind(key)
        .fetch_all(&mut **tx)
        .await?;
    rows.iter()
        .map(|v| serde_json::from_str(v).map_err(|_| Problem::Internal))
        .collect()
}
pub(super) async fn run(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let key = uuid_param("runId", &key)?;
        let dto = rows(
            &mut ctx.tx,
            &key,
            concat!(include_str!("run.sql"), " WHERE r.id=$1::text::uuid"),
        )
        .await?
        .pop()
        .ok_or(Problem::Missing)?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(run_defaults(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
pub(super) async fn task(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn read(app: &App, headers: &HeaderMap, key: &str) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let key = uuid_param("taskId", key)?;
    let task = view(&mut ctx.tx, &key, false).await?;
    let history = rows(&mut ctx.tx, &key, include_str!("history.sql")).await?;
    let runs = task_runs(&mut ctx.tx, &key).await?;
    let intent = rows(&mut ctx.tx, &key, include_str!("intent.sql"))
        .await?
        .pop();
    let dependencies=rows(&mut ctx.tx,&key,"SELECT json_build_object('taskId',o.id,'title',o.title,'state',o.state,'reason',d.reason)::text FROM task_dependencies d JOIN tasks o ON o.id=d.depends_on_task_id WHERE d.task_id=$1::text::uuid ORDER BY d.created_at").await?;
    let blocks=rows(&mut ctx.tx,&key,"SELECT json_build_object('taskId',o.id,'title',o.title,'state',o.state,'reason',d.reason)::text FROM task_dependencies d JOIN tasks o ON o.id=d.task_id WHERE d.depends_on_task_id=$1::text::uuid ORDER BY d.created_at").await?;
    let blocking:Vec<String>=sqlx::query_scalar("SELECT o.id::text FROM task_dependencies d JOIN tasks o ON o.id=d.depends_on_task_id WHERE d.task_id=$1::text::uuid AND o.state NOT IN ('accepted','cancelled') AND NOT EXISTS (
        SELECT 1 FROM capability_request_links l JOIN capability_requests c ON c.id=l.request_id WHERE l.blocked_task_id=d.task_id AND c.provider_task_id=o.id AND c.state IN ('published','consumer_integration','verified_closed')) ORDER BY d.created_at").bind(&key).fetch_all(&mut *ctx.tx).await?;
    let evidence:i64=sqlx::query_scalar("SELECT count(*) FROM evidence_records WHERE subject_id=$1::text::uuid OR subject_id IN (SELECT id FROM agent_runs WHERE task_id=$1::text::uuid)").bind(&key).fetch_one(&mut *ctx.tx).await?;
    let roles: Vec<_> = ["owner", "admin", "member", "auditor"]
        .into_iter()
        .filter(|role| aicos_authz::can(role, "task.review"))
        .collect();
    let basis:Option<String>=sqlx::query_scalar("SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM memberships WHERE tenant_id=t.tenant_id AND user_id=$2::text::uuid AND state='active' AND role=ANY($3)) THEN NULL
        WHEN reviewer_user_id IS NOT NULL THEN CASE WHEN reviewer_user_id=$2::text::uuid THEN 'named_reviewer' END WHEN created_by IS DISTINCT FROM $2::text::uuid THEN 'reviewer'
        WHEN NOT EXISTS(SELECT 1 FROM memberships WHERE tenant_id=t.tenant_id AND user_id<>$2::text::uuid AND state='active' AND role=ANY($3)) THEN 'sole_reviewer' END FROM tasks t WHERE t.id=$1::text::uuid")
        .bind(&key).bind(&ctx.user).bind(roles).fetch_one(&mut *ctx.tx).await?;
    let state = task["state"].as_str().ok_or(Problem::Internal)?;
    let status = match state {
        "accepted" | "failed" | "cancelled" => state,
        "in_review" => "awaiting_review",
        _ => "open",
    };
    let decision = history
        .iter()
        .rev()
        .find(|v| status == state && v["toState"] == state);
    let outcome = json!({"status":status,"decidedBy":decision.map(|v|&v["actorId"]),"decidedByType":decision.map(|v|&v["actorType"]),
        "decidedAt":decision.map(|v|&v["createdAt"]),"reason":decision.map(|v|&v["reason"]),"evidenceCount":evidence});
    let acceptance = if state == "accepted" {
        rows(&mut ctx.tx, &key, include_str!("acceptance.sql"))
            .await?
            .pop()
    } else {
        None
    };
    ctx.tx.commit().await?;
    let etag = format!("\"{}\"", task["version"]);
    Ok(([(ETAG,etag)],Entity(json!({"task":task,"runIntent":intent,"transitions":history,"runs":runs,"dependsOn":dependencies,"blocks":blocks,
        "blockingTaskIds":blocking,"reviewBasis":basis,"outcome":outcome,"acceptance":acceptance}))).into_response())
}

pub(super) async fn task_runs(tx: &mut Tx, key: &str) -> Result<Vec<Value>, Problem> {
    rows(
        tx,
        key,
        concat!(
            include_str!("run.sql"),
            " WHERE r.task_id=$1::text::uuid ORDER BY r.created_at DESC"
        ),
    )
    .await
    .map(|runs| runs.into_iter().map(run_defaults).collect())
}

// Old runs predate the cost fields. Preserve object order for HTTP cache validators.
fn run_defaults(mut run: Value) -> Value {
    if run["limits"].get("maxCostMicros").is_none() {
        run["limits"]["maxCostMicros"] = Value::Null;
    }
    if run["usage"]["costMicros"].is_null() {
        run["usage"]["costMicros"] = json!(0);
    }
    run
}
