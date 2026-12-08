//! Previewing, approving, revising, pausing, resuming and cancelling a recurring schedule.
//!
//! Every approval re-runs the preview in the same transaction and requires the basis the person
//! saw. Authority changes are conditional on the version the person saw (If-Match) and lock the
//! waiting occurrence first (the scheduler's lock order), so a pause or revision racing a firing
//! either precedes it whole or sees that it fired.
use super::schedule::{self, Schedule};
use super::terms::{self, Terms};
use super::{Event, company_of, materialize, may_manage, refused, scope, stored, uuid_param, view};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    idempotency::PostKey,
    resources::{TenantScope, change::Change, input, write},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sqlx::Row;

type Tx = super::Tx;

async fn company(tx: &mut Tx, raw: &str) -> Result<String, Problem> {
    super::super::oneshot::company(tx, raw).await
}

async fn now(tx: &mut Tx) -> Result<DateTime<Utc>, Problem> {
    Ok(sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&mut **tx)
        .await?)
}

pub(in crate::resources::routines) fn owner_required() -> Problem {
    refused(
        StatusCode::FORBIDDEN,
        "routine_owner_required",
        "Only an owner approves unattended paid work. Set both caps to $0, or ask an owner to approve this schedule. Nothing was saved.",
    )
}

fn conflict(detail: &str) -> Problem {
    Problem::CodedConflict("routine_authority_conflict", detail.to_owned(), None)
}

pub(in crate::resources::routines) fn blocked(p: &Value) -> Problem {
    let why: Vec<&str> = p["blockers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|b| b["message"].as_str())
        .collect();
    Problem::CodedConflict(
        "routine_terms_unavailable",
        format!("{} Nothing was saved.", why.join(" ")),
        None,
    )
}

/// The previewed terms and the basis being approved, or every validation issue.
fn approval(obj: &serde_json::Map<String, Value>) -> Result<(Terms, String), Problem> {
    let parsed = terms::parse(obj, &["previewBasis"]);
    let basis = obj
        .get("previewBasis")
        .and_then(Value::as_str)
        .filter(|b| super::super::oneshot::terms::basis_shape(b));
    match (parsed, basis) {
        (Ok(t), Some(b)) => Ok((t, b.to_owned())),
        (parsed, basis) => {
            let mut errors = parsed.err().unwrap_or_default();
            if basis.is_none() {
                errors.push(issue(
                    "previewBasis",
                    "Expected the basis of the preview being approved (sha256:…)",
                ));
            }
            Err(input::invalid(errors))
        }
    }
}

/// Re-run the preview as the approver and require exactly what they saw.
async fn approved(
    ctx: &mut TenantScope,
    company: &str,
    t: &Terms,
    basis: &str,
) -> Result<terms::Preview, Problem> {
    if (t.occurrence_cap > 0 || t.cumulative_cap > 0) && ctx.role != "owner" {
        return Err(owner_required());
    }
    let p = terms::preview(
        &mut ctx.tx,
        company,
        &ctx.user,
        &ctx.role,
        t,
        chrono::Utc::now(),
    )
    .await?;
    if p.blocked {
        return Err(blocked(&p.dto));
    }
    if p.dto["basis"].as_str() != Some(basis) {
        return Err(terms::stale());
    }
    Ok(p)
}

/// Insert one approved revision written by the caller.
pub(in crate::resources::routines) async fn insert_revision(
    ctx: &mut TenantScope,
    company: &str,
    routine: &str,
    revision: i32,
    t: &Terms,
    p: &terms::Preview,
    basis: &str,
) -> Result<(), Problem> {
    let (cron, seconds, anchor_local) = match &t.when {
        terms::When::Cron(e) => (Some(e.clone()), None, None),
        terms::When::Interval { seconds, anchor } => (None, Some(*seconds as i32), Some(*anchor)),
    };
    let anchor_at: Option<DateTime<Utc>> = match &p.schedule.rule {
        schedule::Rule::Interval { anchor, .. } => Some(*anchor),
        schedule::Rule::Cron(_) => None,
    };
    let anchor_offset = p.dto["schedule"]["anchor"]["utcOffsetSeconds"]
        .as_i64()
        .map(|n| n as i32);
    let (session, boundary, pinned) = match &t.context {
        terms::Context::Fresh => (None, None, None),
        terms::Context::Continuing { session, pinned } => (
            Some(session.clone()),
            Some(if pinned.is_some() { "pinned" } else { "latest" }),
            *pinned,
        ),
    };
    let mut shown = p.dto.clone();
    if let Some(o) = shown.as_object_mut() {
        o.remove("canApprove");
    }
    sqlx::query(
        "INSERT INTO routine_revisions (tenant_id, company_id, routine_id, revision, instruction, schedule_kind,
            cron, interval_seconds, anchor_local, anchor_at, anchor_offset_seconds, time_zone, fold, ends_at,
            missed_trigger, context_kind, context_session_id, context_boundary, context_pinned_revision,
            occurrence_cap_micros, cumulative_cap_micros, created_by, sponsor_id, sponsor_role,
            preview_basis, approved_preview, approved_at)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
                 $14, $15, $16, $17::text::uuid, $18, $19, $20, $21, $22::text::uuid, $22::text::uuid, $23,
                 $24, $25::text::jsonb, clock_timestamp())",
    )
    .bind(&ctx.tenant)
    .bind(company)
    .bind(routine)
    .bind(revision)
    .bind(&t.instruction)
    .bind(if cron.is_some() { "cron" } else { "interval" })
    .bind(cron)
    .bind(seconds)
    .bind(anchor_local)
    .bind(anchor_at)
    .bind(anchor_offset)
    .bind(&t.zone)
    .bind(t.fold.as_str())
    .bind(t.ends)
    .bind(t.missed)
    .bind(if session.is_some() {
        "continuing"
    } else {
        "fresh"
    })
    .bind(session)
    .bind(boundary)
    .bind(pinned)
    .bind(t.occurrence_cap)
    .bind(t.cumulative_cap)
    .bind(&ctx.user)
    .bind(&ctx.role)
    .bind(basis)
    .bind(shown.to_string())
    .execute(&mut *ctx.tx)
    .await?;
    Ok(())
}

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

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(raw): Path<String>,
    req: Request,
) -> Response {
    create_inner(&app, &id, &raw, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn create_inner(
    app: &App,
    id: &RequestId,
    raw: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let company = company(&mut ctx.tx, raw).await?;
    let obj = input::object(&req)?;
    let (t, basis) = approval(obj)?;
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
    let p = approved(&mut ctx, &company, &t, &basis).await?;
    let key: String = sqlx::query_scalar(
        "INSERT INTO routines (tenant_id, company_id, project_id, agent_id, kind, state, title)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4::text::uuid, 'recurring', 'enabled', $5)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&t.project)
    .bind(&t.agent)
    .bind(&t.title)
    .fetch_one(&mut *ctx.tx)
    .await?;
    insert_revision(&mut ctx, &company, &key, 1, &t, &p, &basis).await?;
    let at = now(&mut ctx.tx).await?;
    sqlx::query(
        "INSERT INTO routine_schedules (tenant_id, company_id, routine_id, cursor_at)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4)",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&key)
    .bind(at)
    .execute(&mut *ctx.tx)
    .await?;
    Event {
        company: &company,
        routine: &key,
        revision: 1,
        kind: "approved",
        run: None,
        reason: None,
        skipped: None,
        catch_up: None,
    }
    .record(&mut ctx.tx, &ctx.tenant, &ctx.user, &ctx.role)
    .await?;
    let first = materialize(
        &mut ctx.tx,
        &ctx.tenant,
        &company,
        &key,
        1,
        &p.schedule,
        at,
        t.ends,
    )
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
        "routine.recurrence_approved",
        "RecurringRoutineApproved",
        json!({"companyId":company,"projectId":t.project,"agentId":t.agent,"revision":1,
               "terms":t.json(),"previewBasis":basis,"firstDueAt":first.map(super::iso)}),
        json!({"routineId":key,"companyId":company,"revision":1}),
    )
    .await?;
    let dto = view(&mut ctx.tx, &company, &key, &ctx.user, &ctx.role).await?;
    idem.store_status(&mut ctx.tx, StatusCode::CREATED, &dto)
        .await?;
    ctx.tx.commit().await?;
    write::response(StatusCode::CREATED, dto)
}

/// The routine as the authority change sees it, with the waiting occurrence locked first.
struct Current {
    company: String,
    state: String,
    revision: i32,
    version: i32,
    sponsor: Option<String>,
    project: String,
    agent: String,
    title: String,
    pending: Option<(String, DateTime<Utc>)>,
}

async fn current(ctx: &mut TenantScope, routine: &str) -> Result<Current, Problem> {
    let pending: Option<(String, DateTime<Utc>)> = sqlx::query_as(
        "SELECT o.id::text, o.due_at FROM routine_occurrences o
          WHERE o.routine_id=$1::text::uuid AND o.state='scheduled' FOR UPDATE",
    )
    .bind(routine)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let company = company_of(&mut ctx.tx, routine).await?;
    let r = sqlx::query(
        "SELECT r.state, r.revision, r.version, r.project_id::text, r.agent_id::text, r.title,
                v.sponsor_id::text AS sponsor
           FROM routines r JOIN routine_revisions v ON v.tenant_id=r.tenant_id AND v.routine_id=r.id
                AND v.revision=r.revision
          WHERE r.id=$1::text::uuid",
    )
    .bind(routine)
    .fetch_one(&mut *ctx.tx)
    .await?;
    Ok(Current {
        company,
        state: r.try_get("state")?,
        revision: r.try_get("revision")?,
        version: r.try_get("version")?,
        sponsor: r.try_get("sponsor")?,
        project: r.try_get("project_id")?,
        agent: r.try_get("agent_id")?,
        title: r.try_get("title")?,
        pending,
    })
}

fn version_check(headers: &HeaderMap, c: &Current) -> Result<(), Problem> {
    let expected = write::expected(headers)?;
    if i64::from(c.version) != expected {
        return Err(Problem::PreconditionFailed(
            "The schedule changed since it was shown. Open it again.",
            Some(c.version),
        ));
    }
    Ok(())
}

pub(in crate::resources::routines) fn forbidden() -> Problem {
    refused(
        StatusCode::FORBIDDEN,
        "routine_cancel_forbidden",
        "Only the schedule's sponsor, an owner or an admin can change it.",
    )
}

/// Cancel the waiting occurrence (by a person) with why.
async fn cancel_pending(
    ctx: &mut TenantScope,
    company: &str,
    routine: &str,
    occurrence: &str,
    code: &str,
    reason: &str,
) -> Result<(), Problem> {
    sqlx::query(
        "UPDATE routine_occurrences SET state='cancelled', reason_code=$2, reason=$3, decided_by=$4::text::uuid,
                decided_at=clock_timestamp(), claim_token=NULL, claimed_until=NULL
          WHERE id=$1::text::uuid AND state='scheduled'",
    )
    .bind(occurrence)
    .bind(code)
    .bind(reason)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "INSERT INTO routine_occurrence_events (tenant_id, company_id, routine_id, occurrence_id, kind, actor_type,
            actor_id, reason_code, reason)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4::text::uuid, 'cancelled', 'human', $5::text::uuid, $6, $7)",
    )
    .bind(&ctx.tenant)
    .bind(company)
    .bind(routine)
    .bind(occurrence)
    .bind(&ctx.user)
    .bind(code)
    .bind(reason)
    .execute(&mut *ctx.tx)
    .await?;
    Ok(())
}

async fn set_cursor(
    ctx: &mut TenantScope,
    routine: &str,
    at: DateTime<Utc>,
) -> Result<(), Problem> {
    sqlx::query(
        "UPDATE routine_schedules SET cursor_at=greatest(cursor_at, $2) WHERE routine_id=$1::text::uuid",
    )
    .bind(routine)
    .bind(at)
    .execute(&mut *ctx.tx)
    .await?;
    Ok(())
}

async fn revision_row(
    tx: &mut Tx,
    routine: &str,
    revision: i32,
) -> Result<sqlx::postgres::PgRow, Problem> {
    Ok(sqlx::query(super::REVISION)
        .bind(routine)
        .bind(revision)
        .fetch_one(&mut **tx)
        .await?)
}

#[allow(clippy::too_many_arguments)]
async fn finish(
    ctx: TenantScope,
    company: &str,
    routine: &str,
    id: &RequestId,
    version: i32,
    action: &str,
    event: &str,
    payload: Value,
) -> Result<Response, Problem> {
    let mut ctx = ctx;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: routine,
        kind: "routine",
        version,
    }
    .record(
        &mut ctx.tx,
        action,
        event,
        payload,
        json!({"routineId":routine,"companyId":company}),
    )
    .await?;
    let dto = view(&mut ctx.tx, company, routine, &ctx.user, &ctx.role).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}

macro_rules! handler {
    ($name:ident, $inner:ident) => {
        pub(super) async fn $name(
            State(app): State<App>,
            Extension(id): Extension<RequestId>,
            Path(raw): Path<String>,
            req: Request,
        ) -> Response {
            $inner(&app, &id, &raw, req)
                .await
                .unwrap_or_else(|e| e.response(&id))
        }
    };
}
handler!(revise, revise_inner);
handler!(approve_draft, approve_draft_inner);
handler!(pause, pause_inner);
handler!(resume, resume_inner);
handler!(cancel, cancel_inner);

async fn revise_inner(
    app: &App,
    id: &RequestId,
    raw: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let routine = uuid_param("routineId", raw)?;
    let obj = input::object(&req)?;
    let c = current(&mut ctx, &routine).await?;
    if !may_manage(&ctx.role, &ctx.user, c.sponsor.as_deref()) {
        return Err(forbidden());
    }
    let (t, basis) = approval(obj)?;
    if !matches!(c.state.as_str(), "enabled" | "paused") {
        return Err(conflict(
            "Only an enabled or paused schedule can be revised. Approve a draft, or create a new schedule.",
        ));
    }
    version_check(req.headers(), &c)?;
    let mut errors = vec![];
    for (k, given, fixed) in [
        ("projectId", &t.project, &c.project),
        ("agentId", &t.agent, &c.agent),
        ("title", &t.title, &c.title),
    ] {
        if given != fixed {
            errors.push(issue(k, "A schedule keeps its project, employee and title"));
        }
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let p = approved(&mut ctx, &c.company, &t, &basis).await?;
    let next = c.revision + 1;
    insert_revision(&mut ctx, &c.company, &routine, next, &t, &p, &basis).await?;
    let updated = sqlx::query(
        "UPDATE routines SET revision=$2 WHERE id=$1::text::uuid AND version=$3 AND state IN ('enabled','paused')",
    )
    .bind(&routine)
    .bind(next)
    .bind(c.version)
    .execute(&mut *ctx.tx)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(Problem::Internal);
    }
    if let Some((o, _)) = &c.pending {
        cancel_pending(
            &mut ctx,
            &c.company,
            &routine,
            o,
            "superseded",
            "Superseded by a newer revision before it fired.",
        )
        .await?;
    }
    let at = now(&mut ctx.tx).await?;
    set_cursor(&mut ctx, &routine, at).await?;
    Event {
        company: &c.company,
        routine: &routine,
        revision: next,
        kind: "revised",
        run: None,
        reason: None,
        skipped: None,
        catch_up: None,
    }
    .record(&mut ctx.tx, &ctx.tenant, &ctx.user, &ctx.role)
    .await?;
    if c.state == "enabled" {
        let cursor: DateTime<Utc> = sqlx::query_scalar(
            "SELECT cursor_at FROM routine_schedules WHERE routine_id=$1::text::uuid",
        )
        .bind(&routine)
        .fetch_one(&mut *ctx.tx)
        .await?;
        materialize(
            &mut ctx.tx,
            &ctx.tenant,
            &c.company,
            &routine,
            next,
            &p.schedule,
            cursor,
            t.ends,
        )
        .await?;
    }
    let company = c.company.clone();
    finish(
        ctx,
        &company,
        &routine,
        id,
        c.version + 1,
        "routine.revised",
        "RecurringRoutineRevised",
        json!({"revision":next,"terms":t.json(),"previewBasis":basis}),
    )
    .await
}

async fn approve_draft_inner(
    app: &App,
    id: &RequestId,
    raw: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let routine = uuid_param("routineId", raw)?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    input::check_keys(obj, &["previewBasis"], &mut errors);
    let basis = obj
        .get("previewBasis")
        .and_then(Value::as_str)
        .filter(|b| super::super::oneshot::terms::basis_shape(b))
        .map(str::to_owned);
    if basis.is_none() {
        errors.push(issue(
            "previewBasis",
            "Expected the basis of the preview being approved (sha256:…)",
        ));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let basis = basis.unwrap_or_default();
    let c = current(&mut ctx, &routine).await?;
    if !matches!(ctx.role.as_str(), "owner" | "admin" | "member") {
        return Err(forbidden());
    }
    if c.state != "draft" {
        return Err(conflict("Only a proposed draft is approved this way."));
    }
    version_check(req.headers(), &c)?;
    let row = revision_row(&mut ctx.tx, &routine, c.revision).await?;
    let t = terms::from_row(&row, c.project.clone(), c.agent.clone(), c.title.clone())?;
    let p = approved(&mut ctx, &c.company, &t, &basis).await?;
    let mut shown = p.dto.clone();
    if let Some(o) = shown.as_object_mut() {
        o.remove("canApprove");
    }
    sqlx::query(
        "UPDATE routine_revisions SET sponsor_id=$3::text::uuid, sponsor_role=$4, preview_basis=$5,
                approved_preview=$6::text::jsonb, approved_at=clock_timestamp()
          WHERE routine_id=$1::text::uuid AND revision=$2 AND approved_at IS NULL",
    )
    .bind(&routine)
    .bind(c.revision)
    .bind(&ctx.user)
    .bind(&ctx.role)
    .bind(&basis)
    .bind(shown.to_string())
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE routines SET state='enabled' WHERE id=$1::text::uuid AND version=$2 AND state='draft'",
    )
    .bind(&routine)
    .bind(c.version)
    .execute(&mut *ctx.tx)
    .await?;
    let at = now(&mut ctx.tx).await?;
    set_cursor(&mut ctx, &routine, at).await?;
    Event {
        company: &c.company,
        routine: &routine,
        revision: c.revision,
        kind: "approved",
        run: None,
        reason: None,
        skipped: None,
        catch_up: None,
    }
    .record(&mut ctx.tx, &ctx.tenant, &ctx.user, &ctx.role)
    .await?;
    materialize(
        &mut ctx.tx,
        &ctx.tenant,
        &c.company,
        &routine,
        c.revision,
        &p.schedule,
        at,
        t.ends,
    )
    .await?;
    let company = c.company.clone();
    finish(
        ctx,
        &company,
        &routine,
        id,
        c.version + 1,
        "routine.recurrence_approved",
        "RecurringRoutineApproved",
        json!({"revision":c.revision,"previewBasis":basis,"draft":true}),
    )
    .await
}

async fn pause_inner(
    app: &App,
    id: &RequestId,
    raw: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let routine = uuid_param("routineId", raw)?;
    let c = current(&mut ctx, &routine).await?;
    if !may_manage(&ctx.role, &ctx.user, c.sponsor.as_deref()) {
        return Err(forbidden());
    }
    if c.state != "enabled" {
        return Err(conflict("Only an enabled schedule can be paused."));
    }
    version_check(req.headers(), &c)?;
    sqlx::query(
        "UPDATE routines SET state='paused' WHERE id=$1::text::uuid AND version=$2 AND state='enabled'",
    )
    .bind(&routine)
    .bind(c.version)
    .execute(&mut *ctx.tx)
    .await?;
    Event {
        company: &c.company,
        routine: &routine,
        revision: c.revision,
        kind: "paused",
        run: None,
        reason: None,
        skipped: None,
        catch_up: None,
    }
    .record(&mut ctx.tx, &ctx.tenant, &ctx.user, &ctx.role)
    .await?;
    let company = c.company.clone();
    finish(
        ctx,
        &company,
        &routine,
        id,
        c.version + 1,
        "routine.paused",
        "RecurringRoutinePaused",
        json!({"revision":c.revision}),
    )
    .await
}

/// What resuming now would do: which instants missed while paused are skipped, whether the one
/// approved catch-up is available, and the next instant.
struct Resumption {
    dto: Value,
    skipped: Vec<DateTime<Utc>>,
    next: Option<DateTime<Utc>>,
    ends: DateTime<Utc>,
    schedule: Schedule,
    catch_up: bool,
}

async fn resumption(
    ctx: &mut TenantScope,
    routine: &str,
    c: &Current,
) -> Result<Resumption, Problem> {
    let row = revision_row(&mut ctx.tx, routine, c.revision).await?;
    let s = stored(&row)?;
    let ends: DateTime<Utc> = row.try_get("ends_at")?;
    let catch_up = row.try_get::<&str, _>("missed_trigger")? == "catch_up_once";
    let at = now(&mut ctx.tx).await?;
    let cursor: DateTime<Utc> = sqlx::query_scalar(
        "SELECT cursor_at FROM routine_schedules WHERE routine_id=$1::text::uuid",
    )
    .bind(routine)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let expired = ends <= at;
    // A waiting occurrence still in the future keeps its place; one already due is skipped.
    let kept = c.pending.as_ref().filter(|(_, due)| *due > at).map(|p| p.1);
    let through = at.min(ends - chrono::Duration::milliseconds(1));
    let found = if kept.is_some() || expired {
        schedule::Found::default()
    } else {
        schedule::instants(&mut ctx.tx, &s, cursor, Some(through), 10_000).await?
    };
    let skipped: Vec<DateTime<Utc>> = found.instants.iter().map(|i| i.at).collect();
    let next = match kept {
        Some(due) => Some(due),
        None if expired => None,
        None => schedule::instants(
            &mut ctx.tx,
            &s,
            at,
            Some(ends - chrono::Duration::milliseconds(1)),
            1,
        )
        .await?
        .instants
        .first()
        .map(|i| i.at),
    };
    let available = catch_up && !skipped.is_empty();
    let mut dto = json!({
        "routineId": routine,
        "version": c.version,
        "revision": c.revision,
        "expired": expired,
        "skipped": {"count": skipped.len(), "countCapped": found.truncated,
                    "first": skipped.first().map(|t| super::iso(*t)),
                    "last": skipped.last().map(|t| super::iso(*t))},
        "catchUp": {"approved": catch_up, "available": available,
                    "dueAt": if available { skipped.last().map(|t| super::iso(*t)) } else { None }},
        "next": next.map(super::iso),
        "endsAt": super::iso(ends),
    });
    dto["basis"] = json!(terms::digest(&json!(["resume", dto.clone()])));
    Ok(Resumption {
        dto,
        skipped,
        next,
        ends,
        schedule: s,
        catch_up: available,
    })
}

pub(super) async fn resume_preview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.start").await?;
        let routine = uuid_param("routineId", &raw)?;
        let c = current(&mut ctx, &routine).await?;
        if !may_manage(&ctx.role, &ctx.user, c.sponsor.as_deref()) {
            return Err(forbidden());
        }
        if c.state != "paused" {
            return Err(conflict("Only a paused schedule can be resumed."));
        }
        let r = resumption(&mut ctx, &routine, &c).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(r.dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

async fn resume_inner(
    app: &App,
    id: &RequestId,
    raw: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let routine = uuid_param("routineId", raw)?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    input::check_keys(obj, &["previewBasis", "catchUp"], &mut errors);
    let basis = obj
        .get("previewBasis")
        .and_then(Value::as_str)
        .filter(|b| super::super::oneshot::terms::basis_shape(b))
        .map(str::to_owned);
    if basis.is_none() {
        errors.push(issue(
            "previewBasis",
            "Expected the basis of the resume preview (sha256:…)",
        ));
    }
    let wants_catch_up = match obj.get("catchUp") {
        None => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => {
            errors.push(issue("catchUp", "Expected a boolean"));
            false
        }
    };
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let c = current(&mut ctx, &routine).await?;
    if !may_manage(&ctx.role, &ctx.user, c.sponsor.as_deref()) {
        return Err(forbidden());
    }
    if c.state != "paused" {
        return Err(conflict("Only a paused schedule can be resumed."));
    }
    version_check(req.headers(), &c)?;
    let r = resumption(&mut ctx, &routine, &c).await?;
    if r.dto["expired"] == json!(true) {
        return Err(conflict(
            "The schedule's authority ended while it was paused; nothing will start. Approve a new schedule.",
        ));
    }
    if r.dto["basis"].as_str() != basis.as_deref() {
        return Err(refused(
            StatusCode::PRECONDITION_FAILED,
            "routine_preview_stale",
            "What resuming would do changed since it was shown (more instants were missed, or the schedule changed). Review it again. Nothing was changed.",
        ));
    }
    if wants_catch_up && !r.catch_up {
        return Err(conflict(
            "No catch-up is available: the schedule's approved rule skips missed instants, or none were missed.",
        ));
    }
    sqlx::query(
        "UPDATE routines SET state='enabled' WHERE id=$1::text::uuid AND version=$2 AND state='paused'",
    )
    .bind(&routine)
    .bind(c.version)
    .execute(&mut *ctx.tx)
    .await?;
    let at = now(&mut ctx.tx).await?;
    if let Some((o, due)) = &c.pending
        && *due <= at
    {
        cancel_pending(
            &mut ctx,
            &c.company,
            &routine,
            o,
            "paused",
            "Its time passed while the schedule was paused.",
        )
        .await?;
    }
    let catch_up = wants_catch_up.then(|| r.skipped.last().copied()).flatten();
    let skipped: Vec<DateTime<Utc>> = r
        .skipped
        .iter()
        .copied()
        .filter(|t| Some(*t) != catch_up)
        .collect();
    if let (Some(first), Some(last)) = (skipped.first(), skipped.last()) {
        Event {
            company: &c.company,
            routine: &routine,
            revision: c.revision,
            kind: "skipped_interval",
            run: None,
            reason: Some((
                "paused",
                "These instants passed while the schedule was paused; nothing was started for them.",
            )),
            skipped: Some((skipped.len() as i32, *first, *last)),
            catch_up,
        }
        .record(&mut ctx.tx, &ctx.tenant, &ctx.user, &ctx.role)
        .await?;
    }
    Event {
        company: &c.company,
        routine: &routine,
        revision: c.revision,
        kind: "resumed",
        run: None,
        reason: None,
        skipped: None,
        catch_up,
    }
    .record(&mut ctx.tx, &ctx.tenant, &ctx.user, &ctx.role)
    .await?;
    let kept = c.pending.as_ref().is_some_and(|(_, due)| *due > at);
    if let Some(due) = catch_up {
        // The one approved catch-up: the latest missed instant, decided by the scheduler now.
        set_cursor(&mut ctx, &routine, due - chrono::Duration::milliseconds(1)).await?;
        sqlx::query(
            "INSERT INTO routine_occurrences (tenant_id, company_id, routine_id, routine_revision, due_at)
             VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4, $5)",
        )
        .bind(&ctx.tenant)
        .bind(&c.company)
        .bind(&routine)
        .bind(c.revision)
        .bind(due)
        .execute(&mut *ctx.tx)
        .await?;
    } else if !kept {
        set_cursor(&mut ctx, &routine, at).await?;
        materialize(
            &mut ctx.tx,
            &ctx.tenant,
            &c.company,
            &routine,
            c.revision,
            &r.schedule,
            at,
            r.ends,
        )
        .await?;
    }
    let company = c.company.clone();
    finish(
        ctx,
        &company,
        &routine,
        id,
        c.version + 1,
        "routine.resumed",
        "RecurringRoutineResumed",
        json!({"revision":c.revision,"skipped":skipped.len(),"catchUpDueAt":catch_up.map(super::iso),
               "nextDueAt":r.next.map(super::iso)}),
    )
    .await
}

async fn cancel_inner(
    app: &App,
    id: &RequestId,
    raw: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let routine = uuid_param("routineId", raw)?;
    let c = current(&mut ctx, &routine).await?;
    let allowed = if c.state == "draft" {
        matches!(ctx.role.as_str(), "owner" | "admin" | "member")
    } else {
        may_manage(&ctx.role, &ctx.user, c.sponsor.as_deref())
    };
    if !allowed {
        return Err(forbidden());
    }
    if !matches!(c.state.as_str(), "draft" | "enabled" | "paused") {
        return Err(Problem::CodedConflict(
            "routine_not_cancellable",
            "The schedule already ended or was cancelled; nothing is left to cancel.".into(),
            None,
        ));
    }
    version_check(req.headers(), &c)?;
    if let Some((o, _)) = &c.pending {
        cancel_pending(
            &mut ctx,
            &c.company,
            &routine,
            o,
            "cancelled",
            "Cancelled by a person before it fired.",
        )
        .await?;
    }
    sqlx::query(
        "UPDATE routines SET state='cancelled', cancelled_by=$3::text::uuid, cancelled_at=clock_timestamp()
          WHERE id=$1::text::uuid AND version=$2 AND state IN ('draft','enabled','paused')",
    )
    .bind(&routine)
    .bind(c.version)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    Event {
        company: &c.company,
        routine: &routine,
        revision: c.revision,
        kind: "cancelled",
        run: None,
        reason: None,
        skipped: None,
        catch_up: None,
    }
    .record(&mut ctx.tx, &ctx.tenant, &ctx.user, &ctx.role)
    .await?;
    let company = c.company.clone();
    finish(
        ctx,
        &company,
        &routine,
        id,
        c.version + 1,
        "routine.cancelled",
        "RecurringRoutineCancelled",
        json!({"revision":c.revision,"wasDraft":c.state == "draft"}),
    )
    .await
}
