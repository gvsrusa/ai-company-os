use super::*;
use crate::tenants::issue;

const ACTIONS: &[&str] = &[
    "triage",
    "accept",
    "reject",
    "clarify",
    "clarified",
    "alternative",
    "start",
    "submit_review",
    "rework",
    "cancel",
];
struct Action<'a> {
    name: &'a str,
    reason: &'a str,
    alternative: Option<&'a str>,
}
fn parse(req: &Request) -> Result<Action<'_>, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    input::choice("action", obj.get("action"), ACTIONS, &mut errors);
    let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
    let alternative = obj
        .get("alternativeVersionId")
        .and_then(|v| integration_input::string("alternativeVersionId", Some(v), &mut errors));
    if alternative.is_some_and(|v| !valid_dto_uuid(v)) {
        errors.push(issue("alternativeVersionId", "Invalid UUID"));
    }
    input::check_keys(
        obj,
        &["action", "reason", "alternativeVersionId"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Action {
        name: obj["action"].as_str().ok_or(Problem::Internal)?,
        reason: reason.ok_or(Problem::Internal)?,
        alternative,
    })
}
pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    act(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
pub(super) fn constraint(e: sqlx::Error, action: Option<&str>, state: &str) -> Problem {
    match (action, e.as_database_error()) {
        (Some(name), Some(d)) if d.is_check_violation() => Problem::LifecycleConflict(format!(
            "“{name}” is not possible while the request is {}.",
            state.replacen('_', " ", 1)
        )),
        (Some(_), Some(d)) if d.is_unique_violation() => {
            Problem::ResourceConflict("This dependency already exists.")
        }
        _ => e.into(),
    }
}
async fn authorized(ctx: &mut TenantScope, row: &PgRow, action: &str) -> Result<(), Problem> {
    let key: &str = row.try_get("id")?;
    let requester: &str = row.try_get("requested_by")?;
    let manager = matches!(ctx.role.as_str(), "owner" | "admin");
    if action == "cancel" {
        if !manager && ctx.user != requester {
            return Err(Problem::ForbiddenDetail(
                "Only the requester or a manager can cancel.",
            ));
        }
        return Ok(());
    }
    if action == "clarified" {
        let assignee = sqlx::query(include_str!("question.sql"))
            .bind(key)
            .fetch_optional(&mut *ctx.tx)
            .await?;
        let holder = assignee
            .as_ref()
            .map(|r| r.try_get::<&str, _>("holder"))
            .transpose()?
            .unwrap_or(requester);
        if holder != ctx.user {
            return Err(Problem::ForbiddenDetail(if ctx.user == requester {
                "This question was handed to a teammate; only they can answer it now."
            } else {
                "Only the person the provider question is assigned to can answer it."
            }));
        }
        return Ok(());
    }
    if !manager {
        return Err(Problem::ForbiddenDetail(
            "Provider decisions are made by the provider team’s owner or admin.",
        ));
    }
    if ctx.user == requester {
        return Err(Problem::ForbiddenDetail(
            "The requester cannot make the provider’s decisions (CAP-010).",
        ));
    }
    if sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM capability_question_assignments WHERE request_id=$1::text::uuid AND assignee_id=$2::text::uuid)")
        .bind(key).bind(&ctx.user).fetch_one(&mut *ctx.tx).await? {
        return Err(Problem::ForbiddenDetail("Someone who was handed this request’s provider question cannot make the provider’s decisions (CAP-010)."));
    }
    if let Some(parent)=sqlx::query("SELECT p.title,p.id::text FROM capability_requests c JOIN capability_requests p ON p.id=c.consolidated_into_id
            WHERE c.id=$1::text::uuid AND p.state NOT IN ('cancelled','expired','rejected')")
        .bind(key).fetch_optional(&mut *ctx.tx).await? {
        return Err(Problem::LifecycleConflict(format!("This request is consolidated into \"{}\" ({}); the provider acts on that request.",parent.try_get::<&str,_>("title")?,parent.try_get::<&str,_>("id")?)));
    }
    Ok(())
}
async fn alternative(
    ctx: &mut TenantScope,
    row: &PgRow,
    version: Option<&str>,
) -> Result<String, Problem> {
    let v = version.ok_or_else(|| {
        Problem::InvalidInput(
            "alternativeVersionId is required.",
            json!([issue("alternativeVersionId", "required")]),
        )
    })?;
    sqlx::query_scalar("SELECT id::text FROM interface_versions WHERE id=$1::text::uuid AND application_id=$2::text::uuid")
        .bind(v).bind(row.try_get::<&str,_>("provider_application_id")?).fetch_optional(&mut *ctx.tx).await?
        .ok_or_else(||Problem::InvalidInput("The alternative must be a published version of the provider application.",json!([issue("alternativeVersionId","not a provider version")])))
}
async fn provider_task(ctx: &mut TenantScope, row: &PgRow) -> Result<String, Problem> {
    let key = row.try_get::<&str, _>("id")?;
    let company = row.try_get::<&str, _>("company_id")?;
    let title = row.try_get::<&str, _>("title")?;
    let state = row.try_get::<&str, _>("state")?;
    let task:String=sqlx::query_scalar("INSERT INTO tasks(tenant_id,company_id,project_id,title,description,acceptance_criteria,source,source_ref,created_by)
        SELECT tenant_id,company_id,provider_project_id,'Provide: '||title,'Requested by another team.'||chr(10)||chr(10)||'Outcome: '||requested_outcome||chr(10)||chr(10)||'Gap: '||gap_evidence,
                acceptance_criteria,'capability_request',id::text,$2::text::uuid FROM capability_requests WHERE id=$1::text::uuid RETURNING id::text")
        .bind(key).bind(&ctx.user).fetch_one(&mut *ctx.tx).await.map_err(|e|constraint(e,Some("accept"),state))?;
    consolidation::link_blocked(ctx, company, key, title, &task).await?;
    Ok(task)
}
async fn release(
    ctx: &mut TenantScope,
    id: &RequestId,
    child: &PgRow,
    primary: &PgRow,
    current: &str,
    why: &str,
) -> Result<(), Problem> {
    let primary_id = primary.try_get::<&str, _>("id")?;
    let child_id = child.try_get::<&str, _>("id")?;
    let title = primary.try_get::<&str, _>("title")?;
    let reason = format!(
        "The primary request \"{title}\" is {current}; this request is handled on its own again. {why}"
    );
    let short = String::from_utf16_lossy(&reason.encode_utf16().take(2000).collect::<Vec<_>>());
    sqlx::query("INSERT INTO capability_decisions(tenant_id,company_id,request_id,kind,actor_id,reason,from_state,to_state,related_request_id)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,'consolidation_released',$4::text::uuid,$5,$6,$6,$7::text::uuid)")
        .bind(&ctx.tenant).bind(child.try_get::<&str,_>("company_id")?).bind(child_id).bind(&ctx.user).bind(short)
        .bind(child.try_get::<&str,_>("state")?).bind(primary_id).execute(&mut *ctx.tx).await?;
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: child_id,
        kind: "capability_request",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "capability_request.consolidation_released",
        "CapabilityRequestChanged",
        json!({"primaryRequestId":primary_id,"reason":reason}),
        json!({"requestId":child_id,"kind":"consolidation_released","primaryRequestId":primary_id}),
    )
    .await
}
async fn children(tx: &mut Tx, parent: &str) -> Result<Vec<PgRow>, Problem> {
    Ok(sqlx::query("SELECT id::text,company_id::text,state,title,version FROM capability_requests WHERE consolidated_into_id=$1::text::uuid
        AND state NOT IN ('rejected','cancelled','expired','verified_closed') ORDER BY created_at,id FOR UPDATE")
        .bind(parent).fetch_all(&mut **tx).await?)
}
async fn act(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let key = uuid_param("requestId", key)?;
    let expected = write::expected(req.headers())?;
    let action = parse(&req)?;
    let row=sqlx::query("SELECT id::text,company_id::text,state,version,requested_by::text,title,provider_application_id::text
        FROM capability_requests WHERE id=$1::text::uuid FOR UPDATE")
        .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let version: i32 = row.try_get("version")?;
    if i64::from(version) != expected {
        return Err(Problem::PreconditionFailed(
            "The request changed since you loaded it.",
            Some(version),
        ));
    }
    authorized(&mut ctx, &row, action.name).await?;
    let mut task = None;
    let mut alt = None;
    let (to, kind) = match action.name {
        "triage" => ("triage", "triage"),
        "clarify" => ("needs_clarification", "needs_clarification"),
        "clarified" => ("triage", "clarified"),
        "reject" => ("rejected", "rejected"),
        "alternative" => {
            alt = Some(alternative(&mut ctx, &row, action.alternative).await?);
            ("rejected", "alternative_proposed")
        }
        "accept" => {
            task = Some(provider_task(&mut ctx, &row).await?);
            ("accepted", "accepted")
        }
        "start" => ("provider_in_progress", "provider_started"),
        "submit_review" => ("provider_review", "provider_review"),
        "rework" => ("provider_in_progress", "provider_rework"),
        "cancel" => ("cancelled", "cancelled"),
        _ => return Err(Problem::Internal),
    };
    Decision {
        delivered: None,
        company: row.try_get("company_id")?,
        request: &key,
        evidence: None,
        provider_task: task.as_deref(),
        alternative: alt.as_deref(),
        action: Some(action.name),
    }
    .apply(
        &mut ctx,
        id,
        version,
        StateChange {
            from: row.try_get("state")?,
            to,
            kind,
            reason: action.reason,
        },
    )
    .await?;
    if !matches!(action.name, "clarify" | "clarified" | "cancel") {
        for child in children(&mut ctx.tx, &key).await? {
            consolidation::catch_up(
                &mut ctx,
                id,
                &child,
                consolidation::Primary {
                    state: to,
                    title: row.try_get("title")?,
                    reason: action.reason,
                    task: task.as_deref(),
                    alternative: alt.as_deref(),
                },
                child.try_get("version")?,
            )
            .await?;
        }
    }
    if matches!(to, "rejected" | "cancelled") {
        for child in children(&mut ctx.tx, &key).await? {
            release(&mut ctx, id, &child, &row, to, action.reason).await?;
        }
    }
    let dto = requests(&mut ctx.tx, None, Some(&key))
        .await?
        .pop()
        .ok_or(Problem::Missing)?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}
