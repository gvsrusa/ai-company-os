use super::*;
use crate::{
    idempotency::PostKey,
    tenants::{issue, type_name},
};
use axum::http::StatusCode;

pub(super) fn uuid<'a>(
    v: Option<&'a Value>,
    name: &str,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    let s = integration_input::string(name, v, errors);
    if s.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue(name, "Invalid UUID"));
    }
    s
}
fn list(v: Option<&Value>, name: &str, criteria: bool, errors: &mut Vec<Value>) -> Value {
    if v.is_none() && !criteria {
        return json!([]);
    }
    let Some(items) = v.and_then(Value::as_array) else {
        errors.push(issue(
            name,
            &format!("Invalid input: expected array, received {}", type_name(v)),
        ));
        return Value::Null;
    };
    let result: Vec<_> = items
        .iter()
        .enumerate()
        .map(|(i, item)| {
            let field = format!("{name}.{i}");
            if criteria {
                input::text(Some(item), &field, 1, 500, errors)
            } else {
                uuid(Some(item), &field, errors)
            }
        })
        .collect();
    if criteria && items.is_empty() {
        errors.push(issue(name, "Too small: expected array to have >=1 items"));
    }
    if items.len() > 20 {
        errors.push(issue(name, "Too big: expected array to have <=20 items"));
    }
    json!(result)
}
fn fields(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let mut body = json!({});
    for name in [
        "requesterProjectId",
        "consumerApplicationId",
        "providerApplicationId",
    ] {
        body[name] = json!(uuid(obj.get(name), name, &mut errors));
    }
    for (name, max) in [("title", 300), ("requestedOutcome", 5000)] {
        body[name] = json!(input::text(obj.get(name), name, 1, max, &mut errors));
    }
    for (name, criteria) in [("acceptanceCriteria", true), ("inspectedVersionIds", false)] {
        body[name] = list(obj.get(name), name, criteria, &mut errors);
    }
    body["gapEvidence"] = json!(input::text(
        obj.get("gapEvidence"),
        "gapEvidence",
        1,
        2000,
        &mut errors
    ));
    for (name, options) in [
        (
            "targetEnvironment",
            &["development", "staging", "production"][..],
        ),
        (
            "dataClassification",
            &["public", "internal", "confidential", "restricted"][..],
        ),
    ] {
        input::choice(name, obj.get(name), options, &mut errors);
        body[name] = json!(obj.get(name));
    }
    body["priority"] = json!(input::bounded_integer(
        obj,
        "priority",
        3,
        1,
        4,
        &mut errors
    ));
    body["blockedTaskIds"] = list(
        obj.get("blockedTaskIds"),
        "blockedTaskIds",
        false,
        &mut errors,
    );
    input::check_keys(
        obj,
        &[
            "requesterProjectId",
            "consumerApplicationId",
            "providerApplicationId",
            "title",
            "requestedOutcome",
            "acceptanceCriteria",
            "inspectedVersionIds",
            "gapEvidence",
            "targetEnvironment",
            "dataClassification",
            "priority",
            "blockedTaskIds",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(body)
}

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    create(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn create(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let company = uuid_param("companyId", key)?;
    let body = fields(&req)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &body,
    )?;
    if let Some((status, dto)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, write::versioned(dto)).into_response());
    }

    let owners=sqlx::query("SELECT p.id::text AS project,c.owning_project_id=p.id AS owns_consumer,
            v.id::text AS provider,v.owning_project_id::text AS provider_project
        FROM projects p JOIN applications c ON c.company_id=p.company_id JOIN applications v ON v.company_id=p.company_id
        WHERE p.company_id=$1::text::uuid AND p.id=$2::text::uuid AND c.id=$3::text::uuid AND v.id=$4::text::uuid")
        .bind(&company).bind(body["requesterProjectId"].as_str()).bind(body["consumerApplicationId"].as_str())
        .bind(body["providerApplicationId"].as_str()).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let project: &str = owners.try_get("project")?;
    let provider: &str = owners.try_get("provider")?;
    let provider_project: &str = owners.try_get("provider_project")?;
    if !owners.try_get::<bool, _>("owns_consumer")? {
        return Err(Problem::ForbiddenDetail(
            "The requesting project must own the consuming application.",
        ));
    }
    if provider_project == project {
        return Err(Problem::InvalidDetail(
            "The provider is owned by the same project; this is not a cross-team request.",
        ));
    }
    let inspected: Vec<String> = serde_json::from_value(body["inspectedVersionIds"].clone())
        .map_err(|_| Problem::Internal)?;
    if !inspected.is_empty() {
        let found:i64=sqlx::query_scalar("SELECT count(*) FROM interface_versions WHERE application_id=$1::text::uuid AND id=ANY($2::text[]::uuid[])")
            .bind(provider).bind(&inspected).fetch_one(&mut *ctx.tx).await?;
        if found as usize != inspected.len() {
            return Err(Problem::InvalidDetail(
                "Inspected versions must be published versions of the provider application.",
            ));
        }
    }
    let blocked: Vec<String> =
        serde_json::from_value(body["blockedTaskIds"].clone()).map_err(|_| Problem::Internal)?;
    let tasks:Vec<(String,String)>=sqlx::query_as("SELECT id::text,state FROM tasks WHERE project_id=$1::text::uuid AND id=ANY($2::text[]::uuid[]) ORDER BY id FOR UPDATE")
        .bind(project).bind(&blocked).fetch_all(&mut *ctx.tx).await?;
    if tasks.len() != blocked.len() {
        return Err(Problem::InvalidDetail(
            "Blocked tasks must belong to the requesting project.",
        ));
    }
    let title = body["title"].as_str().ok_or(Problem::Internal)?;
    let request_id:String=sqlx::query_scalar("INSERT INTO capability_requests(tenant_id,company_id,requester_project_id,consumer_application_id,provider_application_id,provider_project_id,
            title,requested_outcome,acceptance_criteria,inspected_version_ids,gap_evidence,target_environment,data_classification,priority,requested_by)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6::text::uuid,$7,$8,$9::text::jsonb,$10::text[]::uuid[],$11,$12,$13,$14,$15::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(&company).bind(project).bind(body["consumerApplicationId"].as_str()).bind(provider).bind(provider_project)
        .bind(title).bind(body["requestedOutcome"].as_str()).bind(body["acceptanceCriteria"].to_string()).bind(&inspected)
        .bind(body["gapEvidence"].as_str()).bind(body["targetEnvironment"].as_str()).bind(body["dataClassification"].as_str())
        .bind(body["priority"].as_i64().ok_or(Problem::Internal)? as i32).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;

    for (task, state) in tasks {
        sqlx::query(
            "INSERT INTO capability_request_links(tenant_id,company_id,request_id,blocked_task_id)
            VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid)",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&request_id)
        .bind(&task)
        .execute(&mut *ctx.tx)
        .await?;
        if state == "proposed" {
            transition(
                &mut ctx,
                id,
                &company,
                &task,
                "proposed",
                "ready",
                &format!("scope agreed; waiting on capability request \"{title}\""),
            )
            .await?;
        }
        if matches!(state.as_str(), "proposed" | "ready") {
            transition(
                &mut ctx,
                id,
                &company,
                &task,
                "ready",
                "blocked",
                &format!("waiting for capability request \"{title}\" from the provider team"),
            )
            .await?;
        }
    }
    sqlx::query("INSERT INTO capability_decisions(tenant_id,company_id,request_id,kind,actor_id,reason,from_state,to_state)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,'submitted',$4::text::uuid,$5,'draft','submitted')")
        .bind(&ctx.tenant).bind(&company).bind(&request_id).bind(&ctx.user).bind(body["gapEvidence"].as_str()).execute(&mut *ctx.tx).await?;
    change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&request_id,kind:"capability_request",version:1}
        .record(&mut ctx.tx,"capability_request.submitted","CapabilityRequested",
            json!({"providerApplicationId":provider,"providerProjectId":provider_project,"blockedTasks":blocked.len()}),
            json!({"requestId":request_id,"providerProjectId":provider_project})).await?;
    let dto = request(&mut ctx.tx, &request_id).await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, write::versioned(dto)).into_response())
}

async fn transition(
    ctx: &mut TenantScope,
    id: &RequestId,
    company: &str,
    task: &str,
    from: &str,
    to: &str,
    reason: &str,
) -> Result<(), Problem> {
    sqlx::query("WITH moved AS (UPDATE tasks SET state=$3 WHERE id=$1::text::uuid AND state=$2 RETURNING id)
        INSERT INTO task_transitions(tenant_id,company_id,task_id,from_state,to_state,actor_type,actor_id,reason,correlation_id)
        SELECT $4::text::uuid,$5::text::uuid,moved.id,$2,$3,'human',$6::text::uuid,$7,$8::text::uuid FROM moved")
        .bind(task).bind(from).bind(to).bind(&ctx.tenant).bind(company).bind(&ctx.user).bind(reason).bind(&id.0)
        .execute(&mut *ctx.tx).await?;
    Ok(())
}
