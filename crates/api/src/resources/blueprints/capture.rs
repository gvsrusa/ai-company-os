use super::*;
use crate::request::JsonBody;
use std::collections::{HashMap, HashSet};

fn maximum(kind: &str, actual: usize, maximum: usize) -> Result<(), Problem> {
    if actual > maximum {
        return Err(Problem::LifecycleConflict(format!(
            "The company has {actual} {kind}; a blueprint holds at most {maximum}."
        )));
    }
    Ok(())
}

fn parents_first(items: Vec<Value>, parent: &str) -> Vec<Value> {
    fn visit(
        index: usize,
        items: &[Value],
        parent: &str,
        keys: &HashMap<&str, usize>,
        seen: &mut HashSet<usize>,
        order: &mut Vec<usize>,
    ) {
        if !seen.insert(index) {
            return;
        }
        if let Some(p) = items[index][parent].as_str().and_then(|key| keys.get(key)) {
            visit(*p, items, parent, keys, seen, order);
        }
        order.push(index);
    }
    let keys = items
        .iter()
        .enumerate()
        .filter_map(|(i, item)| Some((item["key"].as_str()?, i)))
        .collect();
    let mut seen = HashSet::new();
    let mut order = Vec::new();
    for i in 0..items.len() {
        visit(i, &items, parent, &keys, &mut seen, &mut order);
    }
    let mut items = items;
    order.into_iter().map(|i| items[i].take()).collect()
}

async fn values(tx: &mut Tx, key: &str, statement: &'static str) -> Result<Vec<Value>, Problem> {
    let rows: Vec<String> = sqlx::query_scalar(statement)
        .bind(key)
        .fetch_all(&mut **tx)
        .await?;
    rows.iter().map(|s| parse(s)).collect()
}

async fn company_content(tx: &mut Tx, company: &str) -> Result<Content, Problem> {
    let departments=values(tx,company,"SELECT json_build_object('key','department:'||d.slug,'slug',d.slug,'name',d.name,'parentKey','department:'||p.slug)::text
        FROM departments d LEFT JOIN departments p ON p.id=d.parent_department_id AND p.company_id=d.company_id
        WHERE d.company_id=$1::text::uuid ORDER BY d.slug").await?;
    maximum("departments", departments.len(), 200)?;
    let departments = parents_first(departments, "parentKey");
    let mut agents=values(tx,company,"SELECT json_build_object(
        'key','agent:'||a.slug,'slug',a.slug,'name',a.name,'roleTitle',a.role_title,'instructions',a.instructions,
        'allowedTools',a.allowed_tools,'modelRoutes',a.model_routes,'designRole',a.design_role,
        'departmentKey','department:'||d.slug,'reportsToKey','agent:'||p.slug)::text FROM agents a
        LEFT JOIN departments d ON d.id=a.department_id AND d.company_id=a.company_id
        LEFT JOIN agents p ON p.id=a.reports_to_agent_id AND p.company_id=a.company_id AND p.status<>'retired'
        WHERE a.company_id=$1::text::uuid AND a.status<>'retired' ORDER BY a.slug").await?;
    maximum("agents", agents.len(), 200)?;
    let mut policy=values(tx,company,"SELECT json_build_object(
        'allowedTools',allowed_tools,'allowedModelRoutes',allowed_model_routes,'maxSteps',max_steps,'maxToolCalls',max_tool_calls,
        'maxTotalTokens',max_total_tokens,'maxDurationSeconds',max_duration_seconds,'maxCostMicros',max_cost_micros,
        'routing',routing,'sandboxNetwork',sandbox_network)::text FROM execution_policies WHERE company_id=$1::text::uuid").await?.pop();
    for item in agents.iter_mut().chain(policy.iter_mut()) {
        item["allowedTools"]
            .as_array_mut()
            .ok_or(Problem::Internal)?
            .retain(|v| v.as_str().is_some_and(|s| content::BUILTIN.contains(&s)));
    }
    let agents = parents_first(agents, "reportsToKey");
    let approvals=values(tx,company,"SELECT json_build_object('action',action,'requiredApprovals',required_approvals,'approverRole',approver_role,
        'expiresAfterHours',expires_after_hours,'gatedEnvironments',gated_environments)::text FROM approval_policies WHERE company_id=$1::text::uuid ORDER BY action").await?;
    let rows=sqlx::query("SELECT id::text,slug,name,description FROM projects WHERE company_id=$1::text::uuid AND status<>'archived' ORDER BY slug").bind(company).fetch_all(&mut **tx).await?;
    maximum("projects", rows.len(), 100)?;
    let mut projects = Vec::with_capacity(rows.len());
    for row in rows {
        let project: &str = row.try_get("id")?;
        let slug: &str = row.try_get("slug")?;
        let requirements=values(tx,project,"SELECT json_build_object('key',coalesce(r.blueprint_key,'project:'||p.slug||'/requirement:'||r.id::text),
            'statement',r.statement,'rationale',r.rationale)::text FROM requirements r JOIN projects p ON p.id=r.project_id WHERE r.project_id=$1::text::uuid AND r.status<>'superseded' ORDER BY r.seq").await?;
        maximum(&format!("requirements in {slug}"), requirements.len(), 200)?;
        let tasks=values(tx,project,"SELECT json_build_object('key',coalesce(t.blueprint_key,'project:'||p.slug||'/task:'||t.id::text),
            'title',t.title,'description',t.description,'acceptanceCriteria',t.acceptance_criteria)::text FROM tasks t JOIN projects p ON p.id=t.project_id
            WHERE t.project_id=$1::text::uuid AND t.source IN ('human','blueprint') AND t.state<>'cancelled'
            AND NOT EXISTS (SELECT 1 FROM tracker_links l WHERE l.task_id=t.id AND l.tracker_text_at IS NOT NULL) ORDER BY t.created_at,t.id").await?;
        maximum(&format!("tasks in {slug}"), tasks.len(), 200)?;
        projects.push(json!({"key":format!("project:{slug}"),"slug":slug,"name":row.try_get::<&str,_>("name")?,
            "description":row.try_get::<&str,_>("description")?,"requirements":requirements,"tasks":tasks}));
    }
    let content = json!({"format":1,"departments":departments,"agents":agents,"executionPolicy":policy,"approvalPolicies":approvals,"projects":projects});
    Content::parse(&content.to_string())
}

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, blueprint)): Path<(String, String)>,
    req: Request,
) -> Response {
    capture(&app, &id, &company, &blueprint, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn capture(
    app: &App,
    id: &RequestId,
    company: &str,
    blueprint: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "blueprint.manage").await?;
    let company = uuid_param("companyId", company)?;
    let blueprint = uuid_param("blueprintId", blueprint)?;
    if req
        .extensions()
        .get::<JsonBody>()
        .is_some_and(|v| !v.0.is_null())
    {
        let mut errors = Vec::new();
        input::check_keys(input::object(&req)?, &[], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
    }
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &json!({}),
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    ensure_company(&mut ctx.tx, &company).await?;
    sqlx::query("SELECT 1 FROM blueprints WHERE company_id=$1::text::uuid AND id=$2::text::uuid")
        .bind(&company)
        .bind(&blueprint)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let content = company_content(&mut ctx.tx, &company).await?;
    let counts = content.counts();
    let data = json!(content);
    let digest = aicos_workspace::revision(aicos_js_json::stringify::canonical(&data).as_bytes());
    let key:String=sqlx::query_scalar("INSERT INTO blueprint_versions (tenant_id,blueprint_id,number,captured_from_company_id,content,digest,created_by)
        SELECT $1::text::uuid,$2::text::uuid,coalesce(max(number),0)+1,$3::text::uuid,$4::text::jsonb,$5,$6::text::uuid FROM blueprint_versions WHERE blueprint_id=$2::text::uuid
        ON CONFLICT (tenant_id,blueprint_id,number) DO NOTHING RETURNING id::text")
        .bind(&ctx.tenant).bind(&blueprint).bind(&company).bind(data.to_string()).bind(&digest).bind(&ctx.user)
        .fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::ResourceConflict("Another capture of this blueprint finished first. Retry."))?;
    let row = sqlx::query(concat!(
        include_str!("version.sql"),
        " WHERE v.id=$1::text::uuid"
    ))
    .bind(&key)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let mut entity = parse(row.try_get("summary")?)?;
    entity["counts"] = counts.clone();
    let mut metadata =
        json!({"versionId":key,"number":entity["number"],"digest":digest,"companyId":company});
    metadata
        .as_object_mut()
        .unwrap()
        .extend(counts.as_object().unwrap().clone());
    let mut payload = metadata.clone();
    payload["id"] = json!(blueprint);
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &blueprint,
        kind: "blueprint",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "blueprint.captured",
        "BlueprintVersionCaptured",
        metadata,
        payload,
    )
    .await?;
    idem.store(&mut ctx.tx, &entity).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(entity)).into_response())
}
