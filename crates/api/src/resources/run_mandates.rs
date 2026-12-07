//! A founder-approved mandate for one task and the platform-started review handoff (ADR-0201).
use super::{
    Tx, change::Change, company_admission, dispatch, input, run_reviews, scope, service_scope,
    uuid_param, valid_dto_uuid, write,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    idempotency::PostKey,
    tenants::issue,
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/tasks/{task_id}/mandates/preview", post(preview))
        .route("/v1/tasks/{task_id}/mandates", post(create))
        .route("/v1/mandates/{mandate_id}", get(read))
        .route("/v1/mandates/{mandate_id}/revoke", post(revoke))
        .route("/v1/mandates/{mandate_id}/renew", post(renew))
}

const OPERATIONS: [&str; 3] = ["implement", "request_review", "address_findings"];

/// The terms as submitted, validated and normalized. Nothing is written.
fn terms(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    for k in ["agentId", "reviewerAgentId"] {
        if !obj
            .get(k)
            .and_then(Value::as_str)
            .is_some_and(valid_dto_uuid)
        {
            errors.push(issue(k, "Invalid UUID"));
        }
    }
    let int = |k: &str, errors: &mut Vec<Value>| match obj.get(k).and_then(Value::as_i64) {
        Some(n) if (0..=1_000_000_000_000).contains(&n) => n,
        _ => {
            errors.push(issue(k, "Expected a whole number of micro-dollars"));
            0
        }
    };
    let budget = int("budgetMicros", &mut errors);
    let share = int("reviewShareMicros", &mut errors);
    if budget <= 0 {
        errors.push(issue("budgetMicros", "The budget must be more than zero"));
    }
    if share >= budget {
        errors.push(issue(
            "reviewShareMicros",
            "The reviewer's share must be less than the whole budget",
        ));
    }
    let expires = obj
        .get("expiresAt")
        .and_then(Value::as_str)
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.with_timezone(&chrono::Utc));
    match expires {
        Some(d)
            if d > chrono::Utc::now() + chrono::Duration::minutes(5)
                && d < chrono::Utc::now() + chrono::Duration::days(31) => {}
        _ => errors.push(issue(
            "expiresAt",
            "Expected a time between 5 minutes and 31 days from now",
        )),
    }
    let ops: Vec<String> = match obj.get("permittedOperations").and_then(Value::as_array) {
        Some(a)
            if a.iter()
                .all(|v| v.as_str().is_some_and(|s| OPERATIONS.contains(&s))) =>
        {
            let mut v: Vec<String> = a
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            v.sort();
            v.dedup();
            v
        }
        _ => {
            errors.push(issue(
                "permittedOperations",
                "Expected a list of implement and request_review",
            ));
            vec![]
        }
    };
    if ops.iter().any(|o| o == "address_findings") && !ops.iter().any(|o| o == "request_review") {
        errors.push(issue(
            "permittedOperations",
            "address_findings needs request_review",
        ));
    }
    if !ops.iter().any(|o| o == "implement") {
        errors.push(issue(
            "permittedOperations",
            "A mandate always permits implement",
        ));
    }
    if obj.get("agentId") == obj.get("reviewerAgentId") {
        errors.push(issue(
            "reviewerAgentId",
            "The reviewer must be a different AI employee",
        ));
    }
    let mut graders = vec![];
    if let Some(list) = obj.get("graders") {
        match list.as_array() {
            Some(a) if a.len() <= 3 => {
                for g in a {
                    let agent = g
                        .get("agentId")
                        .and_then(Value::as_str)
                        .filter(|s| valid_dto_uuid(s));
                    let role = g
                        .get("role")
                        .and_then(Value::as_str)
                        .filter(|r| matches!(*r, "grader" | "adviser"));
                    let share = g
                        .get("shareMicros")
                        .and_then(Value::as_i64)
                        .filter(|n| *n > 0 && *n <= share);
                    let extra = g.as_object().is_some_and(|o| {
                        o.keys()
                            .any(|k| !matches!(k.as_str(), "agentId" | "role" | "shareMicros"))
                    });
                    match (agent, role, share, extra) {
                        (Some(a), Some(r), Some(s), false)
                            if Some(a) != obj.get("agentId").and_then(Value::as_str)
                                && Some(a) != obj.get("reviewerAgentId").and_then(Value::as_str)
                                && !graders.iter().any(|x: &Value| x["agentId"] == a) =>
                        {
                            graders.push(json!({"agentId":a,"role":r,"shareMicros":s}))
                        }
                        _ => errors.push(issue("graders", "Each grader or adviser is another AI employee with a share of at most the review pool")),
                    }
                }
            }
            _ => errors.push(issue("graders", "At most three graders or advisers")),
        }
        if !graders.is_empty() && !ops.iter().any(|o| o == "request_review") {
            errors.push(issue("graders", "Graders and advisers need request_review"));
        }
    }
    input::check_keys(
        obj,
        &[
            "agentId",
            "reviewerAgentId",
            "permittedOperations",
            "budgetMicros",
            "reviewShareMicros",
            "expiresAt",
            "graders",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(
        json!({"agentId":obj["agentId"],"reviewerAgentId":obj["reviewerAgentId"],"permittedOperations":ops,
        "budgetMicros":budget,"reviewShareMicros":share,"implementerBudgetMicros":budget-share,"graders":graders,
        "expiresAt":expires.ok_or(Problem::Internal)?.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)}),
    )
}

/// The plain-language terms the sponsor approves, with the names of everyone involved.
async fn explain(tx: &mut Tx, task: &str, t: &Value) -> Result<Value, Problem> {
    let row = sqlx::query(
        "SELECT tk.company_id::text, tk.title, a.name AS agent, a.status AS agent_status, r.name AS reviewer, r.status AS reviewer_status
           FROM tasks tk
           LEFT JOIN agents a ON a.company_id=tk.company_id AND a.id=$2::text::uuid
           LEFT JOIN agents r ON r.company_id=tk.company_id AND r.id=$3::text::uuid
          WHERE tk.id=$1::text::uuid",
    )
    .bind(task)
    .bind(t["agentId"].as_str())
    .bind(t["reviewerAgentId"].as_str())
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    let (agent, reviewer): (Option<String>, Option<String>) =
        (row.try_get("agent")?, row.try_get("reviewer")?);
    let (Some(agent), Some(reviewer)) = (agent, reviewer) else {
        return Err(Problem::MissingDetail(
            "Both AI employees must belong to this task's company.",
        ));
    };
    for (who, status) in [
        (&agent, row.try_get::<Option<&str>, _>("agent_status")?),
        (
            &reviewer,
            row.try_get::<Option<&str>, _>("reviewer_status")?,
        ),
    ] {
        if status != Some("active") {
            return Err(Problem::CodedConflict(
                "mandate_unavailable",
                format!(
                    "{who} is not active, so it cannot work under a mandate; nothing was recorded."
                ),
                None,
            ));
        }
    }
    let usd = |m: i64| format!("${:.2}", m as f64 / 1_000_000.0);
    let review = t["permittedOperations"]
        .as_array()
        .is_some_and(|a| a.iter().any(|v| v == "request_review"));
    let mut lines = vec![
        format!(
            "{agent} may work on \"{}\" and publish its change for review.",
            row.try_get::<&str, _>("title")?
        ),
        format!(
            "{agent} may spend up to {} on model calls.",
            usd(t["implementerBudgetMicros"].as_i64().unwrap_or(0))
        ),
    ];
    if review {
        lines.push(format!("When {agent} publishes a change, {reviewer} reviews it read-only with up to {}; {reviewer} cannot change, test or publish anything.", usd(t["reviewShareMicros"].as_i64().unwrap_or(0))));
    }
    for g in t["graders"].as_array().into_iter().flatten() {
        let name: Option<(String, String)> = sqlx::query_as(
            "SELECT a.name, a.status FROM agents a JOIN tasks tk ON tk.company_id=a.company_id WHERE tk.id=$1::text::uuid AND a.id=$2::text::uuid",
        )
        .bind(task)
        .bind(g["agentId"].as_str())
        .fetch_optional(&mut **tx)
        .await?;
        let Some((name, status)) = name else {
            return Err(Problem::MissingDetail(
                "Every grader or adviser must belong to this task's company.",
            ));
        };
        if status != "active" {
            return Err(Problem::CodedConflict(
                "mandate_unavailable",
                format!(
                    "{name} is not active, so it cannot work under a mandate; nothing was recorded."
                ),
                None,
            ));
        }
        lines.push(format!(
            "{name} also reads it as {} {} with up to {} of the review pool, if that much is left when it starts.",
            if g["role"] == "grader" { "a" } else { "an" },
            g["role"].as_str().unwrap_or(""),
            usd(g["shareMicros"].as_i64().unwrap_or(0))
        ));
    }
    // ADR-0210: the connectors the implementer holds now are the ones this consent covers.
    let connectors: Vec<String> = sqlx::query_scalar(
        "SELECT t FROM agents a CROSS JOIN LATERAL unnest(a.allowed_tools) t
          WHERE a.id=$1::text::uuid AND t ~ '^(http|mcp):' ORDER BY t",
    )
    .bind(t["agentId"].as_str())
    .fetch_all(&mut **tx)
    .await?;
    lines.push(if connectors.is_empty() {
        format!("{agent} uses no connectors; granting one later needs a new mandate.")
    } else {
        format!(
            "{agent} may use these connectors: {}. Granting another later needs a new mandate.",
            connectors.join(", ")
        )
    });
    if t["permittedOperations"]
        .as_array()
        .is_some_and(|a| a.iter().any(|v| v == "address_findings"))
    {
        lines.push(format!("If the review reports findings, {agent} runs once more to address them with what is left of its budget."));
    }
    let asked: i64 = t["graders"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|g| g["shareMicros"].as_i64())
        .sum();
    if asked >= t["reviewShareMicros"].as_i64().unwrap_or(0) && asked > 0 {
        lines.push("Graders and advisers together ask for at least the whole review pool: the reviewer keeps a minimal share, and whoever starts after the pool runs out is refused.".into());
    }
    let until = t["expiresAt"]
        .as_str()
        .and_then(|v| chrono::DateTime::parse_from_rfc3339(v).ok())
        .map(|d| {
            d.with_timezone(&chrono::Utc)
                .format("%-d %b %Y, %H:%M UTC")
                .to_string()
        })
        .unwrap_or_default();
    lines.push(format!(
        "Everything stops at {until} or when you revoke the mandate; a person still accepts the work."
    ));
    Ok(
        json!({"companyId":row.try_get::<&str,_>("company_id")?,"agentName":agent,"reviewerName":reviewer,"lines":lines}),
    )
}

async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    req: Request,
) -> Response {
    preview_inner(&app, &id, task, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn preview_inner(
    app: &App,
    _id: &RequestId,
    task: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let task = uuid_param("taskId", &task)?;
    let t = terms(&req)?;
    let explained = explain(&mut ctx.tx, &task, &t).await?;
    ctx.tx.commit().await?;
    Ok::<_, Problem>(Entity(json!({"taskId":task,"terms":t,"summary":explained})).into_response())
}

async fn view(tx: &mut Tx, mandate: &str) -> Result<Value, Problem> {
    let m = sqlx::query(r#"SELECT m.id::text, m.task_id::text, m.company_id::text, m.sponsor_id::text, m.agent_id::text, m.reviewer_agent_id::text,
            m.permitted_operations, m.budget_micros, m.review_share_micros, m.status, m.revoked_reason, m.version,
            to_char(m.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at,
            to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
            to_char(m.revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS revoked_at,
            m.expires_at <= now() AS expired, m.connector_tools
          FROM run_mandates m WHERE m.id=$1::text::uuid"#)
        .bind(mandate).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
    let runs = sqlx::query(r#"SELECT id::text, state, review_of_run_id IS NOT NULL AS review FROM agent_runs WHERE mandate_id=$1::text::uuid ORDER BY created_at"#)
        .bind(mandate).fetch_all(&mut **tx).await?
        .iter().map(|r| Ok(json!({"runId":r.try_get::<&str,_>("id")?,"state":r.try_get::<&str,_>("state")?,"role":if r.try_get::<bool,_>("review")? {"reviewer"} else {"implementer"}})))
        .collect::<Result<Vec<_>, Problem>>()?;
    let handoffs = sqlx::query(r#"SELECT id::text, parent_run_id::text, request_id::text, state, child_run_id::text, refused_reason, role, reserved_micros,
            to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
          FROM run_handoffs WHERE mandate_id=$1::text::uuid ORDER BY created_at"#)
        .bind(mandate).fetch_all(&mut **tx).await?
        .iter().map(|h| Ok(json!({"id":h.try_get::<&str,_>("id")?,"parentRunId":h.try_get::<&str,_>("parent_run_id")?,"requestId":h.try_get::<&str,_>("request_id")?,
            "state":h.try_get::<&str,_>("state")?,"childRunId":h.try_get::<Option<&str>,_>("child_run_id")?,"refusedReason":h.try_get::<Option<&str>,_>("refused_reason")?,"role":h.try_get::<&str,_>("role")?,"reservedMicros":h.try_get::<Option<i64>,_>("reserved_micros")?,
            "createdAt":h.try_get::<&str,_>("created_at")?})))
        .collect::<Result<Vec<_>, Problem>>()?;
    let wakes = sqlx::query(r#"SELECT parent_run_id::text, state, followup_run_id::text, refused_reason FROM run_wakes WHERE mandate_id=$1::text::uuid ORDER BY created_at"#)
        .bind(mandate).fetch_all(&mut **tx).await?
        .iter().map(|r| Ok(json!({"parentRunId":r.try_get::<&str,_>("parent_run_id")?,"state":r.try_get::<&str,_>("state")?,
            "followupRunId":r.try_get::<Option<&str>,_>("followup_run_id")?,"refusedReason":r.try_get::<Option<&str>,_>("refused_reason")?})))
        .collect::<Result<Vec<_>, Problem>>()?;
    let recipients = sqlx::query("SELECT agent_id::text, role, requested_share_micros FROM run_mandate_recipients WHERE mandate_id=$1::text::uuid ORDER BY role, agent_id")
        .bind(mandate).fetch_all(&mut **tx).await?
        .iter().map(|r| Ok(json!({"agentId":r.try_get::<&str,_>("agent_id")?,"role":r.try_get::<&str,_>("role")?,"shareMicros":r.try_get::<i64,_>("requested_share_micros")?})))
        .collect::<Result<Vec<_>, Problem>>()?;
    let renewals = sqlx::query(r#"SELECT to_char(previous_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS previous,
            to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS until, renewed_by::text,
            to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
          FROM run_mandate_renewals WHERE mandate_id=$1::text::uuid ORDER BY created_at"#)
        .bind(mandate).fetch_all(&mut **tx).await?
        .iter().map(|r| Ok(json!({"previousExpiresAt":r.try_get::<&str,_>("previous")?,"expiresAt":r.try_get::<&str,_>("until")?,
            "renewedBy":r.try_get::<&str,_>("renewed_by")?,"renewedAt":r.try_get::<&str,_>("at")?})))
        .collect::<Result<Vec<_>, Problem>>()?;
    let status = if m.try_get::<&str, _>("status")? == "revoked" {
        "revoked"
    } else if m.try_get::<bool, _>("expired")? {
        "expired"
    } else {
        "active"
    };
    Ok(
        json!({"id":m.try_get::<&str,_>("id")?,"taskId":m.try_get::<&str,_>("task_id")?,"companyId":m.try_get::<&str,_>("company_id")?,
        "sponsorId":m.try_get::<&str,_>("sponsor_id")?,"agentId":m.try_get::<&str,_>("agent_id")?,"reviewerAgentId":m.try_get::<&str,_>("reviewer_agent_id")?,
        "permittedOperations":m.try_get::<Vec<String>,_>("permitted_operations")?,"budgetMicros":m.try_get::<i64,_>("budget_micros")?,
        "reviewShareMicros":m.try_get::<i64,_>("review_share_micros")?,"status":status,"revokedReason":m.try_get::<Option<&str>,_>("revoked_reason")?,
        "revokedAt":m.try_get::<Option<&str>,_>("revoked_at")?,"expiresAt":m.try_get::<&str,_>("expires_at")?,"createdAt":m.try_get::<&str,_>("created_at")?,
        "version":m.try_get::<i32,_>("version")?,"runs":runs,"handoffs":handoffs,"renewals":renewals,"graders":recipients,"wakes":wakes,
        "connectorTools":m.try_get::<Option<Vec<String>>,_>("connector_tools")?}),
    )
}

async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    req: Request,
) -> Response {
    create_inner(&app, &id, task, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn create_inner(
    app: &App,
    id: &RequestId,
    task: String,
    req: Request,
) -> Result<Response, Problem> {
    let id = id.clone();
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let task = uuid_param("taskId", &task)?;
    let t = terms(&req)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &t,
    )?;
    let (status, dto) = if let Some(stored) = idem.replay(&mut ctx.tx).await? {
        stored
    } else {
        let explained = explain(&mut ctx.tx, &task, &t).await?;
        let company = explained["companyId"].as_str().ok_or(Problem::Internal)?;
        company_admission::require_open(&mut ctx.tx, company).await?;
        let key: String = sqlx::query_scalar("INSERT INTO run_mandates (tenant_id,company_id,task_id,sponsor_id,agent_id,reviewer_agent_id,permitted_operations,budget_micros,review_share_micros,expires_at)
                VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6::text::uuid,$7::text[],$8,$9,$10::text::timestamptz) RETURNING id::text")
                .bind(&ctx.tenant).bind(company).bind(&task).bind(&ctx.user).bind(t["agentId"].as_str()).bind(t["reviewerAgentId"].as_str())
                .bind(serde_json::from_value::<Vec<String>>(t["permittedOperations"].clone()).map_err(|_| Problem::Internal)?)
                .bind(t["budgetMicros"].as_i64()).bind(t["reviewShareMicros"].as_i64()).bind(t["expiresAt"].as_str())
                .fetch_one(&mut *ctx.tx).await?;
        for g in t["graders"].as_array().into_iter().flatten() {
            sqlx::query("INSERT INTO run_mandate_recipients (tenant_id,company_id,mandate_id,agent_id,role,requested_share_micros)
                    VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6)")
                    .bind(&ctx.tenant).bind(company).bind(&key).bind(g["agentId"].as_str()).bind(g["role"].as_str()).bind(g["shareMicros"].as_i64())
                    .execute(&mut *ctx.tx).await?;
        }
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id: &id,
            key: &key,
            kind: "run_mandate",
            version: 1,
        }
        .record(
            &mut ctx.tx,
            "run_mandate.approved",
            "RunMandateApproved",
            json!({"taskId":task,"terms":t,"summary":explained["lines"]}),
            json!({"mandateId":key,"taskId":task}),
        )
        .await?;
        let dto = view(&mut ctx.tx, &key).await?;
        idem.store_status(&mut ctx.tx, StatusCode::CREATED, &dto)
            .await?;
        (StatusCode::CREATED, dto)
    };
    ctx.tx.commit().await?;
    Ok::<_, Problem>(
        (
            status,
            [(header::ETAG, format!("\"{}\"", dto["version"]))],
            Entity(dto),
        )
            .into_response(),
    )
}

async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(mandate): Path<String>,
    req: Request,
) -> Response {
    read_inner(&app, &id, mandate, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn read_inner(
    app: &App,
    _id: &RequestId,
    mandate: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.read").await?;
    let mandate = uuid_param("mandateId", &mandate)?;
    let dto = view(&mut ctx.tx, &mandate).await?;
    ctx.tx.commit().await?;
    Ok::<_, Problem>(
        (
            [(header::ETAG, format!("\"{}\"", dto["version"]))],
            Entity(dto),
        )
            .into_response(),
    )
}

async fn revoke(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(mandate): Path<String>,
    req: Request,
) -> Response {
    revoke_inner(&app, &id, mandate, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn revoke_inner(
    app: &App,
    id: &RequestId,
    mandate: String,
    req: Request,
) -> Result<Response, Problem> {
    let id = id.clone();
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let mandate = uuid_param("mandateId", &mandate)?;
    let expected = write::expected(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    let reason = obj
        .get("reason")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|r| (1..=500).contains(&r.chars().count()));
    if reason.is_none() {
        errors.push(issue("reason", "Give a reason of 1 to 500 characters"));
    }
    input::check_keys(obj, &["reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let row: Option<(i32, String)> = sqlx::query_as(
        "SELECT version, status FROM run_mandates WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&mandate)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let (version, status) = row.ok_or(Problem::Missing)?;
    if i64::from(version) != expected {
        return Err(Problem::PreconditionFailed(
            "The mandate changed since you read it; nothing was recorded.",
            None,
        ));
    }
    if status != "active" {
        return Err(Problem::CodedConflict(
            "mandate_unavailable",
            "The mandate is already revoked; nothing was recorded.".into(),
            None,
        ));
    }
    let changed = sqlx::query("UPDATE run_mandates SET status='revoked', revoked_by=$2::text::uuid, revoked_reason=$3 WHERE id=$1::text::uuid")
            .bind(&mandate).bind(&ctx.user).bind(reason).execute(&mut *ctx.tx).await?;
    if changed.rows_affected() != 1 {
        return Err(Problem::Forbidden);
    }
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id: &id,
        key: &mandate,
        kind: "run_mandate",
        version: version + 1,
    }
    .record(
        &mut ctx.tx,
        "run_mandate.revoked",
        "RunMandateRevoked",
        json!({"reason":reason}),
        json!({"mandateId":mandate}),
    )
    .await?;
    let dto = view(&mut ctx.tx, &mandate).await?;
    ctx.tx.commit().await?;
    Ok((
        [(header::ETAG, format!("\"{}\"", dto["version"]))],
        Entity(dto),
    )
        .into_response())
}

async fn renew(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(mandate): Path<String>,
    req: Request,
) -> Response {
    renew_inner(&app, &id, mandate, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

/// ADR-0205: more time under the same terms. Any broader term needs a new mandate (new consent).
async fn renew_inner(
    app: &App,
    id: &RequestId,
    mandate: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let mandate = uuid_param("mandateId", &mandate)?;
    let expected = write::expected(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    let expires = obj
        .get("expiresAt")
        .and_then(Value::as_str)
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.with_timezone(&chrono::Utc));
    if !expires.is_some_and(|d| d < chrono::Utc::now() + chrono::Duration::days(31)) {
        errors.push(issue(
            "expiresAt",
            "Expected a time within 31 days from now",
        ));
    }
    let broader: Vec<&str> = [
        "agentId",
        "reviewerAgentId",
        "permittedOperations",
        "budgetMicros",
        "reviewShareMicros",
    ]
    .into_iter()
    .filter(|k| obj.contains_key(*k))
    .collect();
    let mut keys = vec!["expiresAt"];
    keys.extend(broader.iter().copied());
    input::check_keys(obj, &keys, &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let current = view(&mut ctx.tx, &mandate).await?;
    let changed: Vec<&str> = broader
        .into_iter()
        .filter(|k| {
            let mut a = obj[*k].clone();
            let mut b = current[*k].clone();
            for v in [&mut a, &mut b] {
                if let Value::Array(x) = v {
                    x.sort_by_key(|e| e.to_string());
                }
            }
            a != b
        })
        .collect();
    if !changed.is_empty() {
        return Err(Problem::CodedConflict(
            "mandate_change_requires_consent",
            format!(
                "A renewal only extends the time. Changing {} needs a new mandate that the sponsor approves; nothing was recorded.",
                changed.join(", ")
            ),
            None,
        ));
    }
    if i64::from(current["version"].as_i64().unwrap_or(0) as i32) != expected {
        return Err(Problem::PreconditionFailed(
            "The mandate changed since you read it; nothing was recorded.",
            None,
        ));
    }
    if current["status"] == "revoked" {
        return Err(Problem::CodedConflict(
            "mandate_unavailable",
            "A revoked mandate cannot be renewed; approve a new one. Nothing was recorded.".into(),
            None,
        ));
    }
    let until = expires.ok_or(Problem::Internal)?;
    let previous: chrono::DateTime<chrono::Utc> = sqlx::query_scalar(
        "SELECT expires_at FROM run_mandates WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&mandate)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if until <= previous {
        return Err(input::invalid(vec![issue(
            "expiresAt",
            "A renewal must end later than the current expiry",
        )]));
    }
    sqlx::query("INSERT INTO run_mandate_renewals (tenant_id,company_id,mandate_id,previous_expires_at,expires_at,renewed_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::uuid)")
        .bind(&ctx.tenant).bind(current["companyId"].as_str()).bind(&mandate).bind(previous).bind(until).bind(&ctx.user)
        .execute(&mut *ctx.tx).await?;
    let changed = sqlx::query("UPDATE run_mandates SET expires_at=$2 WHERE id=$1::text::uuid")
        .bind(&mandate)
        .bind(until)
        .execute(&mut *ctx.tx)
        .await?;
    if changed.rows_affected() != 1 {
        return Err(Problem::Forbidden);
    }
    let version = current["version"].as_i64().unwrap_or(0) as i32 + 1;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &mandate,
        kind: "run_mandate",
        version,
    }
    .record(
        &mut ctx.tx,
        "run_mandate.renewed",
        "RunMandateRenewed",
        json!({"previousExpiresAt":previous.to_rfc3339(),"expiresAt":until.to_rfc3339()}),
        json!({"mandateId":mandate}),
    )
    .await?;
    let dto = view(&mut ctx.tx, &mandate).await?;
    ctx.tx.commit().await?;
    Ok((
        [(header::ETAG, format!("\"{}\"", dto["version"]))],
        Entity(dto),
    )
        .into_response())
}

/// Run start under a mandate: the terms must still hold, and the run's cost limit becomes the
/// implementer's part of the budget. Returns that limit.
/// No row lock: the service principal (follow-ups) cannot lock mandates, and a revocation
/// racing the start is caught by `mandate_fence()` at the run's first effect.
pub(in crate::resources) async fn for_start(
    tx: &mut Tx,
    mandate: &str,
    task: &str,
    agent: &str,
    followup: bool,
) -> Result<i64, Problem> {
    let m = sqlx::query("SELECT task_id::text, agent_id::text, status, expires_at <= now() AS expired,
            (budget_micros - review_share_micros - coalesce((SELECT sum((r.usage->>'costMicros')::bigint) FROM agent_runs r
                WHERE r.mandate_id=m.id AND r.review_of_run_id IS NULL), 0))::bigint AS cap,
            (SELECT count(*) FROM agent_runs r WHERE r.mandate_id=m.id AND r.review_of_run_id IS NULL) AS implementing,
            'address_findings' = ANY (permitted_operations) AS may_follow_up,
            (SELECT string_agg(t, ', ' ORDER BY t) FROM agents a CROSS JOIN LATERAL unnest(a.allowed_tools) t
              WHERE a.id=m.agent_id AND t ~ '^(http|mcp):' AND m.connector_tools IS NOT NULL
                AND NOT t = ANY (m.connector_tools)) AS broader
          FROM run_mandates m WHERE id=$1::text::uuid")
        .bind(mandate).fetch_optional(&mut **tx).await?
        .ok_or(Problem::MissingDetail("The mandate was not found."))?;
    let refuse = |why: &str| {
        Err(Problem::CodedConflict(
            "mandate_unavailable",
            format!("{why}; nothing was started."),
            None,
        ))
    };
    if m.try_get::<&str, _>("task_id")? != task || m.try_get::<&str, _>("agent_id")? != agent {
        return refuse("The mandate covers another task or AI employee");
    }
    if m.try_get::<&str, _>("status")? != "active" {
        return refuse("The mandate was revoked");
    }
    if m.try_get::<bool, _>("expired")? {
        return refuse("The mandate expired");
    }
    if let Some(broader) = m.try_get::<Option<String>, _>("broader")? {
        return Err(Problem::CodedConflict(
            "mandate_change_requires_consent",
            format!(
                "The AI employee was granted connectors after the mandate was approved ({broader}); approve a new mandate to cover them. Nothing was started."
            ),
            None,
        ));
    }
    let implementing: i64 = m.try_get("implementing")?;
    if followup {
        if !m.try_get::<bool, _>("may_follow_up")? || implementing != 1 {
            return refuse("The mandate allows no further implementing run");
        }
        if m.try_get::<i64, _>("cap")? <= 0 {
            return refuse("The implementer's part of the budget is used up");
        }
    } else if implementing > 0 {
        return refuse(
            "The mandate already started its implementing run; approve a new mandate for another",
        );
    }
    Ok(m.try_get("cap")?)
}

/// Job: create the review handoff for every finished mandated run with a pull request (once),
/// then start the review child for each claimed handoff under the tenant's service principal.
pub(crate) async fn pass(app: &App) -> Result<usize, Problem> {
    Ok(report(app).await?.0)
}

/// One pass; also returns the failure class of each handoff that could not be settled.
pub(crate) async fn report(app: &App) -> Result<(usize, Vec<String>), Problem> {
    let mut tx = app.db.begin().await?;
    let claims: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT tenant_id::text, handoff_id::text, claim_token::text FROM auth.claim_mandate_handoffs(20, 120)",
    )
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let n = claims.len();
    let mut failed = vec![];
    for (tenant, handoff, claim) in claims {
        if let Err(e) = one(app, tenant, &handoff, &claim).await {
            let (_, code, detail) = e.description();
            eprintln!("mandate handoff {handoff} not settled: {code}");
            failed.push(format!(
                "{code}: {}",
                detail.chars().take(300).collect::<String>()
            ));
        }
    }
    let mut tx = app.db.begin().await?;
    let wakes: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT tenant_id::text, wake_id::text, claim_token::text FROM auth.claim_mandate_wakes(20, 120)",
    )
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    for (tenant, wake, claim) in &wakes {
        if let Err(e) = one_wake(app, tenant.clone(), wake, claim).await {
            let (_, code, detail) = e.description();
            eprintln!("mandate wake {wake} not settled: {code}");
            failed.push(format!(
                "{code}: {}",
                detail.chars().take(300).collect::<String>()
            ));
        }
    }
    Ok((n + wakes.len(), failed))
}

async fn one(app: &App, tenant: String, handoff: &str, claim: &str) -> Result<(), Problem> {
    let id = RequestId(uuid::Uuid::new_v4().to_string());
    let mut ctx = service_scope(app.db.begin().await?, tenant).await?;
    // Serialize every child of the mandate on its row: reservations from the pool cannot overlap.
    sqlx::query("SELECT 1 FROM run_mandates m JOIN run_handoffs h ON h.mandate_id=m.id WHERE h.id=$1::text::uuid FOR UPDATE OF m")
        .bind(handoff)
        .execute(&mut *ctx.tx)
        .await?;
    let h = sqlx::query("SELECT h.parent_run_id::text, h.recipient_agent_id::text, h.request_id::text, h.role, m.id::text AS mandate, m.status,
            coalesce(h.requested_share_micros, m.review_share_micros) AS wanted,
            (m.review_share_micros - coalesce((SELECT sum(x.reserved_micros) FROM run_handoffs x WHERE x.mandate_id=m.id AND x.state='started'),0))::bigint AS remaining,
            m.expires_at <= now() AS expired, m.review_share_micros, m.sponsor_id::text, m.company_id::text,
            EXISTS (SELECT 1 FROM memberships s WHERE s.tenant_id=m.tenant_id AND s.user_id=m.sponsor_id AND s.state='active' AND s.role IN ('owner','admin','member')) AS sponsor_ok,
            EXISTS (SELECT 1 FROM agents a WHERE a.tenant_id=m.tenant_id AND a.id=h.recipient_agent_id AND a.status='active') AS reviewer_ok
          FROM run_handoffs h JOIN run_mandates m ON m.id=h.mandate_id
         WHERE h.id=$1::text::uuid AND h.claim_token=$2::text::uuid AND h.state='requested' FOR UPDATE OF h")
        .bind(handoff).bind(claim).fetch_optional(&mut *ctx.tx).await?;
    let Some(h) = h else { return Ok(()) };
    let refusal = if h.try_get::<&str, _>("status")? != "active" {
        Some("the mandate was revoked before the review could start".to_owned())
    } else if h.try_get::<bool, _>("expired")? {
        Some("the mandate expired before the review could start".to_owned())
    } else if !h.try_get::<bool, _>("sponsor_ok")? {
        Some("the sponsor can no longer start runs in this organization".to_owned())
    } else if !h.try_get::<bool, _>("reviewer_ok")? {
        Some("the named reviewer is no longer an active AI employee".to_owned())
    } else if h.try_get::<i64, _>("remaining")? < h.try_get::<i64, _>("wanted")? {
        Some(format!(
            "review budget exhausted: {} micro-dollars left in the review pool, {} needed",
            h.try_get::<i64, _>("remaining")?,
            h.try_get::<i64, _>("wanted")?
        ))
    } else {
        None
    };
    let parent: String = h.try_get("parent_run_id")?;
    let outcome = match refusal {
        Some(r) => Err(r),
        None => {
            sqlx::query("SAVEPOINT handoff")
                .execute(&mut *ctx.tx)
                .await?;
            let opts = run_reviews::Child {
                mandate: h.try_get("mandate")?,
                cost_cap: h.try_get("wanted")?,
                initiated_by: h.try_get("sponsor_id")?,
            };
            match run_reviews::start_child(
                app,
                &mut ctx,
                &id,
                &parent,
                h.try_get("recipient_agent_id")?,
                Some(&opts),
            )
            .await
            {
                Ok(dto) => Ok(dto["id"].as_str().ok_or(Problem::Internal)?.to_owned()),
                Err(e) => {
                    let (status, _, detail) = e.description();
                    if !status.is_client_error() {
                        return Err(e);
                    }
                    let detail = detail.to_owned();
                    sqlx::query("ROLLBACK TO SAVEPOINT handoff")
                        .execute(&mut *ctx.tx)
                        .await?;
                    Err(detail)
                }
            }
        }
    };
    let child = match &outcome {
        Ok(child) => {
            sqlx::query("UPDATE run_handoffs SET state='started', child_run_id=$2::text::uuid, reserved_micros=$3, decided_at=now(), claim_token=NULL, claimed_until=NULL WHERE id=$1::text::uuid")
                .bind(handoff).bind(child).bind(h.try_get::<i64, _>("wanted")?).execute(&mut *ctx.tx).await?;
            Some(child.clone())
        }
        Err(reason) => {
            sqlx::query("UPDATE run_handoffs SET state='refused', refused_reason=left($2,1000), decided_at=now(), claim_token=NULL, claimed_until=NULL WHERE id=$1::text::uuid")
                .bind(handoff).bind(reason).execute(&mut *ctx.tx).await?;
            None
        }
    };
    Change { tenant: &ctx.tenant, user: &ctx.user, id: &id, key: handoff, kind: "run_handoff", version: 1 }
        .record_as(&mut ctx.tx, "service", if child.is_some() { "run_handoff.started" } else { "run_handoff.refused" }, "RunHandoffDecided",
            json!({"parentRunId":parent,"childRunId":child,"refusedReason":outcome.as_ref().err(),"requestId":h.try_get::<&str,_>("request_id")?}),
            json!({"handoffId":handoff,"parentRunId":parent,"childRunId":child}))
        .await?;
    let (tenant, user) = (ctx.tenant.clone(), ctx.user.clone());
    ctx.tx.commit().await?;
    if let (Some(child), Some(key)) = (child, app.work_key.as_deref()) {
        dispatch::Dispatcher {
            db: &app.db,
            execution: &app.execution,
            signing_key: key.as_bytes(),
        }
        .deliver(
            &Change {
                tenant: &tenant,
                user: &user,
                id: &id,
                key: &child,
                kind: "agent_run",
                version: 1,
            },
            None,
        )
        .await?;
    }
    Ok(())
}

/// ADR-0208: start the one follow-up implementing run with the reviews' findings as feedback,
/// under current authority, or record why not.
async fn one_wake(app: &App, tenant: String, wake: &str, claim: &str) -> Result<(), Problem> {
    let id = RequestId(uuid::Uuid::new_v4().to_string());
    let mut ctx = service_scope(app.db.begin().await?, tenant).await?;
    let w = sqlx::query("SELECT w.parent_run_id::text, m.id::text AS mandate, m.status, m.expires_at <= now() AS expired,
            m.agent_id::text, m.reviewer_agent_id::text, m.task_id::text, m.company_id::text,
            EXISTS (SELECT 1 FROM memberships s WHERE s.tenant_id=m.tenant_id AND s.user_id=m.sponsor_id AND s.state='active' AND s.role IN ('owner','admin','member')) AS sponsor_ok,
            (SELECT t.state FROM tasks t WHERE t.id=m.task_id) AS task_state
          FROM run_wakes w JOIN run_mandates m ON m.id=w.mandate_id
         WHERE w.id=$1::text::uuid AND w.claim_token=$2::text::uuid AND w.state='requested' FOR UPDATE OF w")
        .bind(wake).bind(claim).fetch_optional(&mut *ctx.tx).await?;
    let Some(w) = w else { return Ok(()) };
    let parent: String = w.try_get("parent_run_id")?;
    let refusal = if w.try_get::<&str, _>("status")? != "active" {
        Some("the mandate was revoked before the follow-up could start".to_owned())
    } else if w.try_get::<bool, _>("expired")? {
        Some("the mandate expired before the follow-up could start".to_owned())
    } else if !w.try_get::<bool, _>("sponsor_ok")? {
        Some("the sponsor can no longer start runs in this organization".to_owned())
    } else if w.try_get::<Option<&str>, _>("task_state")? != Some("in_review") {
        Some("the task is no longer waiting for review (a person already decided it)".to_owned())
    } else {
        None
    };
    let outcome = match refusal {
        Some(r) => Err(r),
        None => {
            sqlx::query("SAVEPOINT wake").execute(&mut *ctx.tx).await?;
            let attempt = async {
                let task: String = w.try_get("task_id")?;
                let rows: Vec<(String, Option<String>, Option<i32>, String)> = sqlx::query_as(
                    "SELECT f.severity, f.path, f.line, f.message FROM run_handoffs h JOIN run_review_findings f ON f.run_id=h.child_run_id
                      WHERE h.parent_run_id=$1::text::uuid ORDER BY f.run_id, f.ordinal LIMIT 20",
                )
                .bind(&parent)
                .fetch_all(&mut *ctx.tx)
                .await?;
                let mut note = String::from("Independent AI review findings to address:");
                for (sev, path, line, msg) in &rows {
                    let at = match (path, line) {
                        (Some(p), Some(l)) => format!(" ({p}:{l})"),
                        (Some(p), None) => format!(" ({p})"),
                        _ => String::new(),
                    };
                    note.push_str(&format!("\n- [{sev}]{at} {msg}"));
                }
                let note: String = note.chars().take(2000).collect();
                // The reviewers' findings send the task back; the reviewer is recorded as the actor.
                sqlx::query("UPDATE tasks SET state='ready' WHERE id=$1::text::uuid AND state='in_review'")
                    .bind(&task).execute(&mut *ctx.tx).await?;
                sqlx::query("INSERT INTO task_transitions(tenant_id,company_id,task_id,from_state,to_state,actor_type,actor_id,reason,correlation_id)
                    VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,'in_review','ready','agent',$4::text::uuid,$5,$6::text::uuid)")
                    .bind(&ctx.tenant).bind(w.try_get::<&str,_>("company_id")?).bind(&task)
                    .bind(w.try_get::<&str,_>("reviewer_agent_id")?).bind(&note).bind(&id.0)
                    .execute(&mut *ctx.tx).await?;
                let dto = crate::resources::tasks::start_followup(app, &mut ctx, &id, &task, w.try_get("agent_id")?, w.try_get("mandate")?).await?;
                Ok::<_, Problem>(dto["id"].as_str().ok_or(Problem::Internal)?.to_owned())
            }
            .await;
            match attempt {
                Ok(run) => Ok(run),
                Err(e) => {
                    let (status, _, detail) = e.description();
                    if !status.is_client_error() {
                        return Err(e);
                    }
                    let detail = detail.to_owned();
                    sqlx::query("ROLLBACK TO SAVEPOINT wake")
                        .execute(&mut *ctx.tx)
                        .await?;
                    Err(detail)
                }
            }
        }
    };
    let followup = match &outcome {
        Ok(run) => {
            sqlx::query("UPDATE run_wakes SET state='started', followup_run_id=$2::text::uuid, decided_at=now(), claim_token=NULL, claimed_until=NULL WHERE id=$1::text::uuid")
                .bind(wake).bind(run).execute(&mut *ctx.tx).await?;
            Some(run.clone())
        }
        Err(reason) => {
            sqlx::query("UPDATE run_wakes SET state='refused', refused_reason=left($2,1000), decided_at=now(), claim_token=NULL, claimed_until=NULL WHERE id=$1::text::uuid")
                .bind(wake).bind(reason).execute(&mut *ctx.tx).await?;
            None
        }
    };
    Change { tenant: &ctx.tenant, user: &ctx.user, id: &id, key: wake, kind: "run_wake", version: 1 }
        .record_as(&mut ctx.tx, "service", if followup.is_some() { "run_wake.started" } else { "run_wake.refused" }, "RunWakeDecided",
            json!({"parentRunId":parent,"followupRunId":followup,"refusedReason":outcome.as_ref().err()}),
            json!({"wakeId":wake,"parentRunId":parent,"followupRunId":followup}))
        .await?;
    let (tenant, user) = (ctx.tenant.clone(), ctx.user.clone());
    ctx.tx.commit().await?;
    if let (Some(run), Some(key)) = (followup, app.work_key.as_deref()) {
        dispatch::Dispatcher {
            db: &app.db,
            execution: &app.execution,
            signing_key: key.as_bytes(),
        }
        .deliver(
            &Change {
                tenant: &tenant,
                user: &user,
                id: &id,
                key: &run,
                kind: "agent_run",
                version: 1,
            },
            None,
        )
        .await?;
    }
    Ok(())
}
