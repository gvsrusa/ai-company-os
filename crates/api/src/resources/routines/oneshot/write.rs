//! Previewing, approving and cancelling a one-shot routine.
//!
//! Approval re-resolves the terms against current state in the same transaction and requires the
//! basis the person saw: a changed employee, policy, project, company spend authorization, zone
//! rule or sponsor role refuses the approval (412) and nothing is written. The routine and its
//! one occurrence are created together; an Idempotency-Key replays the original 201.
use super::{company, may_cancel, refused, scope, terms, uuid_param, view};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    idempotency::PostKey,
    resources::{change::Change, input, write},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

pub(super) async fn preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(raw): Path<String>,
    req: Request,
) -> Response {
    preview_inner(&app, &raw, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn preview_inner(app: &App, raw: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let company = company(&mut ctx.tx, raw).await?;
    let t = terms::parse(input::object(&req)?, &[]).map_err(input::invalid)?;
    let p = terms::preview(
        &mut ctx.tx,
        &company,
        &ctx.user,
        &ctx.role,
        &t,
        chrono::Utc::now(),
    )
    .await?;
    ctx.tx.commit().await?;
    Ok(Entity(p.dto).into_response())
}

pub(super) async fn confirm(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(raw): Path<String>,
    req: Request,
) -> Response {
    confirm_inner(&app, &id, &raw, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn confirm_inner(
    app: &App,
    id: &RequestId,
    raw: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let company = company(&mut ctx.tx, raw).await?;
    let obj = input::object(&req)?;
    let parsed = terms::parse(obj, &["previewBasis"]);
    let basis = obj
        .get("previewBasis")
        .and_then(Value::as_str)
        .filter(|b| terms::basis_shape(b));
    let t = match (parsed, basis) {
        (Ok(t), Some(_)) => t,
        (parsed, basis) => {
            let mut errors = parsed.err().unwrap_or_default();
            if basis.is_none() {
                errors.push(issue(
                    "previewBasis",
                    "Expected the basis of the preview being approved (sha256:…)",
                ));
            }
            return Err(input::invalid(errors));
        }
    };
    let basis = basis.unwrap_or_default().to_owned();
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
    if t.spend > 0 && ctx.role != "owner" {
        return Err(refused(
            StatusCode::FORBIDDEN,
            "routine_owner_required",
            "Only an owner approves unattended paid work. Set the spend limit to $0, or ask an owner to approve this routine. Nothing was saved.",
        ));
    }
    let p = terms::preview(
        &mut ctx.tx,
        &company,
        &ctx.user,
        &ctx.role,
        &t,
        chrono::Utc::now(),
    )
    .await?;
    let Some((due, fold)) = p.due else {
        return Err(refused(
            StatusCode::UNPROCESSABLE_ENTITY,
            "routine_time_ambiguous",
            "That local time occurs twice in this time zone (the clocks go back). Choose the earlier or the later occurrence. Nothing was saved.",
        ));
    };
    if p.blocked {
        let why: Vec<&str> = p.dto["blockers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|b| b["message"].as_str())
            .collect();
        return Err(Problem::CodedConflict(
            "routine_terms_unavailable",
            format!("{} Nothing was saved.", why.join(" ")),
            None,
        ));
    }
    if p.dto["basis"].as_str() != Some(basis.as_str()) {
        return Err(refused(
            StatusCode::PRECONDITION_FAILED,
            "routine_preview_stale",
            "What this routine would run changed since it was previewed (the employee, policy, project, spend authorization or time-zone rules). Preview it again and approve what is shown. Nothing was saved.",
        ));
    }
    let mut approved = p.dto.clone();
    if let Some(o) = approved.as_object_mut() {
        o.remove("canApprove");
    }
    let key: String = sqlx::query_scalar(
        "INSERT INTO routines (tenant_id, company_id, project_id, agent_id, title, instruction, local_time,
            time_zone, utc_offset_seconds, fold, due_at, expires_at, spend_limit_micros, missed_trigger,
            preview_basis, approved_preview, sponsor_id, sponsor_role)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4::text::uuid, $5, $6, $7, $8, $9, $10, $11, $12,
                 $13, $14, $15, $16::text::jsonb, $17::text::uuid, $18)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&t.project)
    .bind(&t.agent)
    .bind(&t.title)
    .bind(&t.instruction)
    .bind(t.local)
    .bind(&t.zone)
    .bind(due.offset)
    .bind(fold.map(terms::Fold::as_str))
    .bind(due.at)
    .bind(t.expires)
    .bind(t.spend)
    .bind(t.missed)
    .bind(&basis)
    .bind(approved.to_string())
    .bind(&ctx.user)
    .bind(&ctx.role)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let occurrence: String = sqlx::query_scalar(
        "INSERT INTO routine_occurrences (tenant_id, company_id, routine_id, routine_revision, due_at)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, 1, $4) RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&key)
    .bind(due.at)
    .fetch_one(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "INSERT INTO routine_occurrence_events (tenant_id, company_id, routine_id, occurrence_id, kind, actor_type, actor_id)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4::text::uuid, 'approved', 'human', $5::text::uuid)",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&key)
    .bind(&occurrence)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "routine",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "routine.approved",
        "RoutineApproved",
        json!({"companyId":company,"projectId":t.project,"agentId":t.agent,"occurrenceId":occurrence,
               "dueAt":terms::iso(due.at),"timeZone":t.zone,"fold":fold.map(terms::Fold::as_str),
               "expiresAt":terms::iso(t.expires),"spendLimitMicros":t.spend,"missedTrigger":t.missed,
               "previewBasis":basis}),
        json!({"routineId":key,"occurrenceId":occurrence,"companyId":company}),
    )
    .await?;
    let dto = view(&mut ctx.tx, &company, &key, &ctx.user, &ctx.role).await?;
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &dto)
        .await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::CREATED, dto)
}

pub(super) async fn cancel(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    cancel_inner(&app, &id, &raw, &headers)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn cancel_inner(
    app: &App,
    id: &RequestId,
    raw: &str,
    headers: &HeaderMap,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "run.start").await?;
    let routine = uuid_param("routineId", raw)?;
    // Lock order shared with the scheduler: the occurrence, then the routine. A firing in
    // progress holds the occurrence; this waits for it and then sees that it fired.
    let occurrence: Option<(String, String, String)> = sqlx::query_as(
        "SELECT o.id::text, o.state, o.company_id::text FROM routine_occurrences o
          WHERE o.routine_id=$1::text::uuid ORDER BY o.created_at LIMIT 1 FOR UPDATE",
    )
    .bind(&routine)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    // Not locked here: a person's FOR UPDATE only sees an enabled routine (RLS), and the
    // occurrence lock above already serializes this cancellation with the firing.
    let r = sqlx::query(
        "SELECT company_id::text, sponsor_id::text, state, version FROM routines WHERE id=$1::text::uuid AND kind='one_shot'",
    )
    .bind(&routine)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let company: String = r.try_get("company_id")?;
    let state: String = r.try_get("state")?;
    let version: i32 = r.try_get("version")?;
    if !may_cancel(
        &ctx.role,
        &ctx.user,
        r.try_get::<&str, _>("sponsor_id")?,
        "enabled",
    ) {
        return Err(refused(
            StatusCode::FORBIDDEN,
            "routine_cancel_forbidden",
            "Only the person who approved this routine, an owner or an admin can cancel it.",
        ));
    }
    let expected = write::expected(headers)?;
    let scheduled = occurrence
        .as_ref()
        .is_some_and(|(_, s, _)| s == "scheduled");
    if state != "enabled" || !scheduled {
        let detail = match state.as_str() {
            "consumed" => {
                "The routine already fired; its task and run are linked on the routine. Cancel the run there if it is still in progress."
            }
            "cancelled" => "The routine was already cancelled.",
            _ => {
                "The routine's occurrence was already decided (skipped, denied or expired); nothing is left to cancel."
            }
        };
        return Err(Problem::CodedConflict(
            "routine_not_cancellable",
            detail.into(),
            None,
        ));
    }
    if i64::from(version) != expected {
        return Err(Problem::PreconditionFailed(
            "The routine changed since it was shown. Open it again.",
            Some(version),
        ));
    }
    let (occurrence, _, _) = occurrence.ok_or(Problem::Internal)?;
    sqlx::query(
        "UPDATE routine_occurrences SET state='cancelled', reason_code='cancelled',
                reason='Cancelled by a person before it fired.', decided_by=$2::text::uuid,
                decided_at=clock_timestamp(), claim_token=NULL, claimed_until=NULL
          WHERE id=$1::text::uuid AND state='scheduled'",
    )
    .bind(&occurrence)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE routines SET state='cancelled', cancelled_by=$2::text::uuid, cancelled_at=clock_timestamp()
          WHERE id=$1::text::uuid AND state='enabled'",
    )
    .bind(&routine)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "INSERT INTO routine_occurrence_events (tenant_id, company_id, routine_id, occurrence_id, kind, actor_type, actor_id, reason_code, reason)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4::text::uuid, 'cancelled', 'human', $5::text::uuid,
                 'cancelled', 'Cancelled by a person before it fired.')",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&routine)
    .bind(&occurrence)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &routine,
        kind: "routine",
        version: version + 1,
    }
    .record(
        &mut ctx.tx,
        "routine.cancelled",
        "RoutineCancelled",
        json!({"occurrenceId":occurrence}),
        json!({"routineId":routine,"occurrenceId":occurrence,"companyId":company}),
    )
    .await?;
    let dto = view(&mut ctx.tx, &company, &routine, &ctx.user, &ctx.role).await?;
    ctx.tx.commit().await?;
    Ok((
        [(header::ETAG, format!("\"{}\"", dto["version"]))],
        Entity(dto),
    )
        .into_response())
}
