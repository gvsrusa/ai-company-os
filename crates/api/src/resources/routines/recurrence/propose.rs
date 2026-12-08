//! An agent proposes a recurring schedule from inside its run: a reviewable draft, never active.
//!
//! The worker presents its signed run envelope. The run must still be queued or running (not
//! cancelled). The draft is for the run's own project and employee, with a fresh context (an agent
//! cannot see private conversations) and the caps it asks for; nothing is scheduled and no
//! authority exists until a person who may start runs previews it and approves it in their own
//! name (positive caps: an owner). An Idempotency-Key replays the original draft.
use super::terms;
use super::{Event, view};
use crate::{
    App,
    http::{Problem, RequestId, parsed_uuid},
    idempotency::PostKey,
    resources::{change::Change, input, service_scope, write},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode, header},
    response::Response,
};
use serde_json::{Value, json};
use sqlx::Row;

/// The run envelope in `Authorization: Bearer`, verified with the deployment's envelope key.
fn envelope(app: &App, headers: &HeaderMap, run: &str) -> Result<String, Problem> {
    let key = app.work_key.as_deref().ok_or_else(|| {
        Problem::NotReadyDetail(
            "The worker envelope signing key is not configured on this deployment.".into(),
        )
    })?;
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or(Problem::UnauthorizedDetail(
            "A valid run envelope is required.",
        ))?;
    let now = chrono::Utc::now().timestamp_millis() as f64;
    let scope = aicos_api_core::envelope::verify(token, key.as_bytes(), now)
        .map_err(|_| Problem::UnauthorizedDetail("A valid run envelope is required."))?;
    if parsed_uuid(run).map(|u| u.to_string()).as_deref() != Some(scope.run_id.as_str()) {
        return Err(Problem::UnauthorizedDetail(
            "The run envelope is for another run.",
        ));
    }
    Ok(scope.tenant_id)
}

pub(super) async fn propose(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    req: Request,
) -> Response {
    inner(&app, &id, &run, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn inner(app: &App, id: &RequestId, run: &str, req: Request) -> Result<Response, Problem> {
    let tenant = envelope(app, req.headers(), run)?;
    let mut ctx = service_scope(app.db.begin().await?, tenant).await?;
    let r = sqlx::query(
        "SELECT company_id::text, project_id::text, agent_id::text, state, cancel_requested_at IS NOT NULL AS cancelling
           FROM agent_runs WHERE id=$1::text::uuid",
    )
    .bind(run)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let obj = input::object(&req)?;
    if !matches!(r.try_get::<&str, _>("state")?, "queued" | "running")
        || r.try_get::<bool, _>("cancelling")?
    {
        return Err(Problem::Refused(
            StatusCode::CONFLICT,
            "run_effect_refused",
            "The run already ended or is being cancelled; it cannot propose a schedule.".into(),
        ));
    }
    let company: String = r.try_get("company_id")?;
    let project: String = r.try_get("project_id")?;
    let agent: String = r.try_get("agent_id")?;
    // The proposal names no project or employee (they are the run's) and only a fresh context.
    let mut errors = vec![];
    for k in ["projectId", "agentId"] {
        if obj.contains_key(k) {
            errors.push(issue(
                k,
                "A proposal is for the run's own project and employee",
            ));
        }
    }
    if obj
        .get("context")
        .is_some_and(|c| c != &json!({"kind": "fresh"}))
    {
        errors.push(issue(
            "context",
            "An agent proposes only a fresh context; a person may continue a conversation when revising",
        ));
    }
    let mut body = obj.clone();
    body.insert("projectId".into(), json!(project));
    body.insert("agentId".into(), json!(agent));
    let t = match terms::parse(&body, &[]) {
        Ok(t) if errors.is_empty() => t,
        Ok(_) => return Err(input::invalid(errors)),
        Err(mut e) => {
            errors.append(&mut e);
            return Err(input::invalid(errors));
        }
    };
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &Value::Object(obj.clone()),
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return write::response(status, body);
    }
    // Validates the zone, end, spacing and that the schedule names a time before its end.
    let p = terms::preview(
        &mut ctx.tx,
        &company,
        &ctx.user,
        "service",
        &t,
        chrono::Utc::now(),
    )
    .await?;
    let key: String = sqlx::query_scalar(
        "INSERT INTO routines (tenant_id, company_id, project_id, agent_id, kind, state, title, proposed_by_run_id)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4::text::uuid, 'recurring', 'draft', $5, $6::text::uuid)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&project)
    .bind(&agent)
    .bind(&t.title)
    .bind(run)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let (cron, seconds, anchor_local) = match &t.when {
        terms::When::Cron(e) => (Some(e.clone()), None, None),
        terms::When::Interval { seconds, anchor } => (None, Some(*seconds as i32), Some(*anchor)),
    };
    let anchor = &p.dto["schedule"]["anchor"];
    let anchor_at = anchor["at"]
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.with_timezone(&chrono::Utc));
    sqlx::query(
        "INSERT INTO routine_revisions (tenant_id, company_id, routine_id, revision, instruction, schedule_kind,
            cron, interval_seconds, anchor_local, anchor_at, anchor_offset_seconds, time_zone, fold, ends_at,
            missed_trigger, occurrence_cap_micros, cumulative_cap_micros, proposed_by_run_id, proposed_by_agent_id)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, 1, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
                 $14, $15, $16, $17::text::uuid, $18::text::uuid)",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&key)
    .bind(&t.instruction)
    .bind(if cron.is_some() { "cron" } else { "interval" })
    .bind(cron)
    .bind(seconds)
    .bind(anchor_local)
    .bind(anchor_at)
    .bind(anchor["utcOffsetSeconds"].as_i64().map(|n| n as i32))
    .bind(&t.zone)
    .bind(t.fold.as_str())
    .bind(t.ends)
    .bind(t.missed)
    .bind(t.occurrence_cap)
    .bind(t.cumulative_cap)
    .bind(run)
    .bind(&agent)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "INSERT INTO routine_schedules (tenant_id, company_id, routine_id, cursor_at)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, clock_timestamp())",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&key)
    .execute(&mut *ctx.tx)
    .await?;
    Event {
        company: &company,
        routine: &key,
        revision: 1,
        kind: "proposed",
        run: Some(run),
        reason: None,
        skipped: None,
        catch_up: None,
    }
    .record(&mut ctx.tx, &ctx.tenant, &ctx.user, "service")
    .await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "routine",
        version: 1,
    }
    .record_as(
        &mut ctx.tx,
        "service",
        "routine.proposed",
        "RecurringRoutineProposed",
        json!({"companyId":company,"projectId":project,"agentId":agent,"runId":run,"terms":t.json()}),
        json!({"routineId":key,"companyId":company,"runId":run}),
    )
    .await?;
    let dto = view(&mut ctx.tx, &company, &key, &ctx.user, "service").await?;
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &dto)
        .await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::CREATED, dto)
}
