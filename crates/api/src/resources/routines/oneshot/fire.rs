//! The one-shot scheduler pass (ADR-0231). Leases due, still-scheduled occurrences across tenants
//! (`auth.claim_routine_occurrences`, the platform claim pattern), then decides each one once
//! under the tenant's service principal with current authority:
//!
//! - fleet stopped: no effect; the claim is released and the occurrence waits (recorded once);
//! - approval expired: `expired`;
//! - later than the grace period: `skipped` unless the approved rule is one catch-up;
//! - sponsor no longer an active owner/admin/member (or no longer an owner for paid work),
//!   employee, policy, project or company no longer allowing the start: `denied` with why;
//! - otherwise `fired`: in one transaction, a task of the routine's project with the approved
//!   instruction (fresh context), made ready on the sponsor's authority, its run through the
//!   ordinary start path (durable dispatch identity), the occurrence's task/run links and the
//!   routine consumed. The run is then handed to dispatch, which passes the admission claim
//!   (ADR-0221); if delivery fails, the persisted dispatch is recovered by the dispatch job.
//!
//! A scheduler that dies before its commit leaves nothing but its lease, which expires; the next
//! pass recovers the same occurrence. Two schedulers never decide one occurrence: the claim
//! token and the row lock admit one, and a decided occurrence is final.
use super::super::super::{TenantScope, readiness, service_scope, tasks};
use super::GRACE_MINUTES;
use crate::{
    App,
    http::{Problem, RequestId},
    resources::{change::Change, dispatch},
};
use serde_json::{Value, json};
use sqlx::Row;

/// Occurrences leased per pass, and how long a lease keeps another scheduler away.
const BATCH: i32 = 20;
const LEASE_SECONDS: i32 = 120;

#[derive(Default)]
struct Report {
    claimed: usize,
    fired: usize,
    skipped: usize,
    denied: usize,
    expired: usize,
    deferred: usize,
    failed: usize,
}

/// One pass; returns the counts as JSON (`aicos-api fire-routines`).
pub(crate) async fn pass(app: &App) -> Result<Value, Problem> {
    let mut tx = app.db.begin().await?;
    let claims: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT tenant_id::text, occurrence_id::text, claim_token::text FROM auth.claim_routine_occurrences($1, $2)",
    )
    .bind(BATCH)
    .bind(LEASE_SECONDS)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let mut report = Report {
        claimed: claims.len(),
        ..Report::default()
    };
    let mut failures: Vec<String> = vec![];
    for (tenant, occurrence, claim) in claims {
        match one(app, tenant, &occurrence, &claim).await {
            Ok(Some("fired")) => report.fired += 1,
            Ok(Some("skipped")) => report.skipped += 1,
            Ok(Some("denied")) => report.denied += 1,
            Ok(Some("expired")) => report.expired += 1,
            Ok(Some(_)) => report.deferred += 1,
            Ok(None) => {}
            Err(e) => {
                report.failed += 1;
                let (_, code, detail) = e.description();
                eprintln!("routine occurrence {occurrence} not decided: {code}");
                failures.push(format!(
                    "{code}: {}",
                    detail.chars().take(300).collect::<String>()
                ));
            }
        }
    }
    Ok(
        json!({"claimed":report.claimed,"fired":report.fired,"skipped":report.skipped,
              "denied":report.denied,"expired":report.expired,"deferred":report.deferred,
              "failed":report.failed,"failures":failures}),
    )
}

/// What the current authority decides before any effect, if it refuses the firing.
fn refusal(
    expired: bool,
    late: bool,
    missed: &str,
    sponsor_role: Option<&str>,
    spend: i64,
) -> Option<(&'static str, &'static str, &'static str)> {
    if expired {
        Some((
            "expired",
            "authority_expired",
            "The approval expired before the occurrence could fire; nothing was started.",
        ))
    } else if late && missed == "skip" {
        Some((
            "skipped",
            "missed",
            "The occurrence was missed (it could not fire within the grace period after its scheduled time) and the approved rule skips missed work; nothing was started.",
        ))
    } else if !matches!(sponsor_role, Some("owner" | "admin" | "member")) {
        Some((
            "denied",
            "sponsor_inactive",
            "The person who approved the routine is no longer an active member who may start runs; nothing was started.",
        ))
    } else if spend > 0 && sponsor_role != Some("owner") {
        Some((
            "denied",
            "sponsor_not_owner",
            "The routine allows paid work, which only an owner may authorize, and its sponsor is no longer an owner; nothing was started.",
        ))
    } else {
        None
    }
}

/// A stable reason code from a refused start's problem code.
fn reason_code(code: &str) -> &str {
    if !code.is_empty()
        && code.len() <= 64
        && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
    {
        code
    } else {
        "start_refused"
    }
}

/// Decide one claimed occurrence. Returns its new state, or `None` if another decision won.
async fn one(
    app: &App,
    tenant: String,
    occurrence: &str,
    claim: &str,
) -> Result<Option<&'static str>, Problem> {
    let id = RequestId(uuid::Uuid::new_v4().to_string());
    let mut ctx = service_scope(app.db.begin().await?, tenant).await?;
    // Lock order shared with cancellation: the occurrence, then the routine.
    let o = sqlx::query(
        "SELECT o.routine_id::text, o.company_id::text, o.claim_count,
                clock_timestamp() > o.due_at + make_interval(mins => $3) AS late
           FROM routine_occurrences o
          WHERE o.id=$1::text::uuid AND o.claim_token=$2::text::uuid AND o.state='scheduled' FOR UPDATE",
    )
    .bind(occurrence)
    .bind(claim)
    .bind(GRACE_MINUTES as i32)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some(o) = o else { return Ok(None) };
    let routine: String = o.try_get("routine_id")?;
    let company: String = o.try_get("company_id")?;
    let attempt: i32 = o.try_get("claim_count")?;
    let late: bool = o.try_get("late")?;
    // ADR-0231 addendum (19b): a recurring routine's occurrence is decided with its revision's
    // terms and the schedule cursor (same lease, same lock order).
    let kind: String = sqlx::query_scalar("SELECT kind FROM routines WHERE id=$1::text::uuid")
        .bind(&routine)
        .fetch_one(&mut *ctx.tx)
        .await?;
    if kind == "recurring" {
        return crate::resources::routines::recurrence::decide(
            app, ctx, &id, occurrence, &routine, &company, attempt, late,
        )
        .await;
    }
    let r = sqlx::query(
        "SELECT r.state, r.project_id::text, r.agent_id::text, r.title, r.instruction, r.sponsor_id::text,
                r.spend_limit_micros, r.missed_trigger, r.expires_at <= clock_timestamp() AS expired,
                (SELECT m.role FROM memberships m WHERE m.tenant_id=r.tenant_id AND m.user_id=r.sponsor_id
                    AND m.state='active') AS sponsor_role,
                (SELECT stopped FROM platform_stop_state()) AS fleet_stopped
           FROM routines r WHERE r.id=$1::text::uuid FOR UPDATE",
    )
    .bind(&routine)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Internal)?;
    if r.try_get::<&str, _>("state")? != "enabled" {
        return Ok(None);
    }
    if r.try_get::<Option<bool>, _>("fleet_stopped")? == Some(true) {
        sqlx::query("UPDATE routine_occurrences SET claim_token=NULL, claimed_until=NULL WHERE id=$1::text::uuid")
            .bind(occurrence)
            .execute(&mut *ctx.tx)
            .await?;
        let noted: bool = sqlx::query_scalar(
            "SELECT coalesce((SELECT kind='deferred' FROM routine_occurrence_events WHERE occurrence_id=$1::text::uuid
                               ORDER BY created_at DESC, id DESC LIMIT 1), false)",
        )
        .bind(occurrence)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if !noted {
            event(&mut ctx, &company, &routine, occurrence, "deferred", Some(("fleet_stopped",
                "The platform's fleet stop is in effect; the occurrence waits and is decided after the stop ends.")), attempt).await?;
        }
        ctx.tx.commit().await?;
        return Ok(Some("deferred"));
    }
    let sponsor: String = r.try_get("sponsor_id")?;
    let mut decision = refusal(
        r.try_get("expired")?,
        late,
        r.try_get("missed_trigger")?,
        r.try_get::<Option<&str>, _>("sponsor_role")?,
        r.try_get("spend_limit_micros")?,
    )
    .map(|(s, c, m)| (s, c.to_owned(), m.to_owned()));
    let mut fired: Option<(String, String)> = None;
    if decision.is_none() {
        sqlx::query("SAVEPOINT routine_fire")
            .execute(&mut *ctx.tx)
            .await?;
        let work = Work {
            project: r.try_get("project_id")?,
            agent: r.try_get("agent_id")?,
            title: r.try_get("title")?,
            instruction: r.try_get("instruction")?,
            sponsor: sponsor.clone(),
            ready: "ready: a one-shot routine approved in advance fired",
        };
        let attempt_start = start(app, &mut ctx, &id, occurrence, &company, &work).await;
        match attempt_start {
            Ok(pair) => fired = Some(pair),
            Err(e) => {
                let (status, code, detail) = e.description();
                if !status.is_client_error() {
                    return Err(e);
                }
                let (code, detail) = (reason_code(code).to_owned(), detail.to_owned());
                sqlx::query("ROLLBACK TO SAVEPOINT routine_fire")
                    .execute(&mut *ctx.tx)
                    .await?;
                decision = Some((
                    "denied",
                    code,
                    format!(
                        "{} Nothing was started.",
                        detail.trim_end_matches(" Nothing was started.")
                    ),
                ));
            }
        }
        sqlx::query("RELEASE SAVEPOINT routine_fire")
            .execute(&mut *ctx.tx)
            .await?;
    }
    let state = match (&fired, &decision) {
        (Some((task, run)), _) => {
            sqlx::query(
                "UPDATE routine_occurrences SET state='fired', task_id=$2::text::uuid, run_id=$3::text::uuid,
                        late=$4, decided_by=$5::text::uuid, decided_at=clock_timestamp(),
                        claim_token=NULL, claimed_until=NULL
                  WHERE id=$1::text::uuid",
            )
            .bind(occurrence)
            .bind(task)
            .bind(run)
            .bind(late)
            .bind(&ctx.user)
            .execute(&mut *ctx.tx)
            .await?;
            event(
                &mut ctx,
                &company,
                &routine,
                occurrence,
                "fired",
                late.then_some((
                    "catch_up",
                    "Fired late as the one approved catch-up of the original occurrence.",
                )),
                attempt,
            )
            .await?;
            "fired"
        }
        (None, Some((state, code, reason))) => {
            sqlx::query(
                "UPDATE routine_occurrences SET state=$2, reason_code=$3, reason=left($4,1000),
                        decided_by=$5::text::uuid, decided_at=clock_timestamp(), claim_token=NULL, claimed_until=NULL
                  WHERE id=$1::text::uuid",
            )
            .bind(occurrence)
            .bind(state)
            .bind(code)
            .bind(reason)
            .bind(&ctx.user)
            .execute(&mut *ctx.tx)
            .await?;
            event(
                &mut ctx,
                &company,
                &routine,
                occurrence,
                state,
                Some((code, reason)),
                attempt,
            )
            .await?;
            *state
        }
        (None, None) => return Err(Problem::Internal),
    };
    sqlx::query(
        "UPDATE routines SET state=$2, closed_at=clock_timestamp() WHERE id=$1::text::uuid AND state='enabled'",
    )
    .bind(&routine)
    .bind(if state == "fired" { "consumed" } else { "ended" })
    .execute(&mut *ctx.tx)
    .await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id: &id,
        key: &routine,
        kind: "routine",
        version: 2,
    }
    .record_as(
        &mut ctx.tx,
        "service",
        &format!("routine.{state}"),
        "RoutineOccurrenceDecided",
        json!({"occurrenceId":occurrence,"state":state,"late":late && state == "fired","attempt":attempt,
               "taskId":fired.as_ref().map(|f| &f.0),"runId":fired.as_ref().map(|f| &f.1),
               "reasonCode":decision.as_ref().map(|d| &d.1),"sponsorId":sponsor}),
        json!({"routineId":routine,"occurrenceId":occurrence,"state":state,
               "runId":fired.as_ref().map(|f| &f.1)}),
    )
    .await?;
    let (tenant, user) = (ctx.tenant.clone(), ctx.user.clone());
    ctx.tx.commit().await?;
    if let (Some((_, run)), Some(key)) = (fired, app.work_key.as_deref())
        && let Err(e) = (dispatch::Dispatcher {
            db: &app.db,
            execution: &app.execution,
            signing_key: key.as_bytes(),
        })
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
        .await
    {
        // The run and its pending dispatch are committed; the dispatch job delivers it.
        eprintln!(
            "run {run} of a routine occurrence awaits dispatch recovery: {}",
            e.description().1
        );
    }
    Ok(Some(state))
}

/// The task and its run: the approved instruction as a new task of the routine's project (no
/// prior session or history: a fresh context), ready on the sponsor's authority, then the
/// ordinary start (policy, employee, company pause and route rechecked there).
pub(in crate::resources::routines) struct Work {
    pub project: String,
    pub agent: String,
    pub title: String,
    pub instruction: String,
    pub sponsor: String,
    /// The task transition's reason (why it became ready without a person present).
    pub ready: &'static str,
}

pub(in crate::resources::routines) async fn start(
    app: &App,
    ctx: &mut TenantScope,
    id: &RequestId,
    occurrence: &str,
    company: &str,
    w: &Work,
) -> Result<(String, String), Problem> {
    let sponsor = w.sponsor.as_str();
    let task: String = sqlx::query_scalar(
        "INSERT INTO tasks (tenant_id, company_id, project_id, title, description, source, source_ref, created_by)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4, $5, 'routine', 'routine-occurrence:'||$6, $7::text::uuid)
         RETURNING id::text",
    )
    .bind(&ctx.tenant)
    .bind(company)
    .bind(&w.project)
    .bind(&w.title)
    .bind(&w.instruction)
    .bind(occurrence)
    .bind(&ctx.user)
    .fetch_one(&mut *ctx.tx)
    .await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &task,
        kind: "task",
        version: 1,
    }
    .record_as(
        &mut ctx.tx,
        "service",
        "task.created",
        "TaskCreated",
        json!({"projectId":w.project,"title":w.title,
               "source":"routine","routineOccurrenceId":occurrence}),
        json!({"taskId":task,"projectId":w.project}),
    )
    .await?;
    // Ready on the sponsor's advance authority (as an authorized-in-advance run is), recorded by
    // the service principal that acted on it.
    let reason = w.ready;
    sqlx::query("UPDATE tasks SET state='ready' WHERE id=$1::text::uuid AND state='proposed'")
        .bind(&task)
        .execute(&mut *ctx.tx)
        .await?;
    sqlx::query(
        "INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, 'proposed', 'ready', 'human', $4::text::uuid, $5, $6::text::uuid)",
    )
    .bind(&ctx.tenant)
    .bind(company)
    .bind(&task)
    .bind(sponsor)
    .bind(reason)
    .bind(&id.0)
    .execute(&mut *ctx.tx)
    .await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &task,
        kind: "task",
        version: 1,
    }
    .record_as(
        &mut ctx.tx,
        "service",
        "task.ready",
        "TaskTransitioned",
        json!({"from":"proposed","to":"ready","reason":reason,"unblockedDependents":[],
               "routineOccurrenceId":occurrence,"authorizedBy":sponsor}),
        json!({"taskId":task,"from":"proposed","to":"ready"}),
    )
    .await?;
    readiness::task_row(&mut ctx.tx, &task, true).await?;
    let agent = &w.agent;
    let dto = tasks::start_plan_task(app, ctx, id, &task, &json!({"agentId": agent}), None).await?;
    let run = dto["id"].as_str().ok_or(Problem::Internal)?.to_owned();
    Ok((task, run))
}

pub(in crate::resources::routines) async fn event(
    ctx: &mut TenantScope,
    company: &str,
    routine: &str,
    occurrence: &str,
    kind: &str,
    why: Option<(&str, &str)>,
    attempt: i32,
) -> Result<(), Problem> {
    sqlx::query(
        "INSERT INTO routine_occurrence_events (tenant_id, company_id, routine_id, occurrence_id, kind, actor_type,
            actor_id, reason_code, reason, attempt)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4::text::uuid, $5, 'service', $6::text::uuid, $7, left($8,1000), $9)",
    )
    .bind(&ctx.tenant)
    .bind(company)
    .bind(routine)
    .bind(occurrence)
    .bind(kind)
    .bind(&ctx.user)
    .bind(why.map(|w| w.0))
    .bind(why.map(|w| w.1))
    .bind(attempt)
    .execute(&mut *ctx.tx)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_authority_is_checked_in_order() {
        assert_eq!(
            refusal(true, true, "skip", None, 0).unwrap().1,
            "authority_expired"
        );
        assert_eq!(
            refusal(false, true, "skip", Some("owner"), 0).unwrap().1,
            "missed"
        );
        assert!(refusal(false, true, "catch_up_once", Some("member"), 0).is_none());
        assert_eq!(
            refusal(false, false, "skip", None, 0).unwrap().1,
            "sponsor_inactive"
        );
        assert_eq!(
            refusal(false, false, "skip", Some("auditor"), 0).unwrap().1,
            "sponsor_inactive"
        );
        assert_eq!(
            refusal(false, false, "skip", Some("admin"), 5).unwrap().1,
            "sponsor_not_owner"
        );
        assert!(refusal(false, false, "skip", Some("owner"), 5).is_none());
        assert!(refusal(false, false, "skip", Some("member"), 0).is_none());
    }

    #[test]
    fn reason_codes_stay_stable() {
        assert_eq!(reason_code("company_paused"), "company_paused");
        assert_eq!(reason_code("Bad-Code"), "start_refused");
        assert_eq!(reason_code(""), "start_refused");
    }
}
