//! Deciding one leased occurrence of a recurring schedule (called from the shared
//! `fire-routines` pass with the occurrence already locked under the service principal).
//!
//! In one transaction, with the routine and its cursor locked:
//! - fleet stopped: no effect; the lease is released and the wait recorded once;
//! - a superseded revision, a paused or an ended schedule: `skipped` (nothing started);
//! - the authority ended: `expired`, and the schedule ends;
//! - later than the grace period under `skip`: `skipped` as missed; under `catch_up_once` this
//!   occurrence is the one catch-up of its recovery window;
//! - sponsor no longer an active owner/admin/member (or not an owner for paid caps), the
//!   conversation no longer readable by the sponsor, or the cumulative cap spent: `denied`;
//! - otherwise `fired` through the one-shot start path (task, ready, run, durable dispatch).
//!
//! Then every further instant that is already missed is recorded as one skipped interval, the
//! cursor moves past them, and the next occurrence is materialized (or the schedule ends when
//! none is left before its end).
use super::super::oneshot::{
    GRACE_MINUTES,
    fire::{Work, event, start},
};
use super::{Event, materialize, schedule, stored, terms};
use crate::{
    App,
    http::{Problem, RequestId},
    resources::{TenantScope, change::Change, dispatch},
};
use chrono::{DateTime, Duration, Utc};
use serde_json::json;
use sqlx::Row;

/// What current authority decides before any effect, if it refuses the firing (pure).
pub(in crate::resources::routines) fn refusal(
    sponsor_role: Option<&str>,
    paid: bool,
    context_revision: Option<Option<i32>>,
    cap_left: Option<i64>,
) -> Option<(&'static str, &'static str, &'static str)> {
    if !matches!(sponsor_role, Some("owner" | "admin" | "member")) {
        Some((
            "denied",
            "sponsor_inactive",
            "The person who approved this schedule is no longer an active member who may start runs; nothing was started.",
        ))
    } else if paid && sponsor_role != Some("owner") {
        Some((
            "denied",
            "sponsor_not_owner",
            "The schedule allows paid work, which only an owner may authorize, and its sponsor is no longer an owner; nothing was started.",
        ))
    } else if context_revision == Some(None) {
        Some((
            "denied",
            "context_access_revoked",
            "The sponsor can no longer read the conversation this schedule continues (it was unshared or deleted); nothing was started.",
        ))
    } else if cap_left.is_some_and(|left| left <= 0) {
        Some((
            "denied",
            "cumulative_cap_exhausted",
            "The schedule's cumulative spend cap is used up; nothing was started and the schedule ended.",
        ))
    } else {
        None
    }
}

#[allow(clippy::too_many_arguments)]
pub(in crate::resources::routines) async fn decide(
    app: &App,
    mut ctx: TenantScope,
    id: &RequestId,
    occurrence: &str,
    routine: &str,
    company: &str,
    attempt: i32,
    late: bool,
) -> Result<Option<&'static str>, Problem> {
    let r = sqlx::query(
        "SELECT r.state, r.revision, r.project_id::text, r.agent_id::text, r.title,
                (SELECT stopped FROM platform_stop_state()) AS fleet_stopped
           FROM routines r WHERE r.id=$1::text::uuid FOR UPDATE",
    )
    .bind(routine)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let cursor: DateTime<Utc> = sqlx::query_scalar(
        "SELECT cursor_at FROM routine_schedules WHERE routine_id=$1::text::uuid FOR UPDATE",
    )
    .bind(routine)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let (due, revision): (DateTime<Utc>, i32) = sqlx::query_as(
        "SELECT due_at, routine_revision FROM routine_occurrences WHERE id=$1::text::uuid",
    )
    .bind(occurrence)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let state: String = r.try_get("state")?;
    let current: i32 = r.try_get("revision")?;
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
            event(&mut ctx, company, routine, occurrence, "deferred", Some(("fleet_stopped",
                "The platform's fleet stop is in effect; the occurrence waits and is decided after the stop ends.")), attempt).await?;
        }
        ctx.tx.commit().await?;
        return Ok(Some("deferred"));
    }
    let v = sqlx::query(super::REVISION)
        .bind(routine)
        .bind(revision)
        .fetch_one(&mut *ctx.tx)
        .await?;
    let s = stored(&v)?;
    let ends: DateTime<Utc> = v.try_get("ends_at")?;
    let now: DateTime<Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&mut *ctx.tx)
        .await?;
    // Instants after this one that are already missed: one recovery window.
    let missed_through =
        (now - Duration::minutes(GRACE_MINUTES)).min(ends - Duration::milliseconds(1));
    let missed: Vec<DateTime<Utc>> =
        if missed_through > due && state == "enabled" && current == revision {
            schedule::instants(&mut ctx.tx, &s, due, Some(missed_through), 10_000)
                .await?
                .instants
                .iter()
                .map(|i| i.at)
                .collect()
        } else {
            vec![]
        };
    let mut end_reason: Option<(&str, &str)> = None;
    let mut fired: Option<(String, String)> = None;
    let mut used_context: Option<(String, i32)> = None;
    let mut decision: Option<(&'static str, String, String)> = if state != "enabled"
        && state != "paused"
    {
        Some((
            "skipped",
            "authority_ended".into(),
            "The schedule had ended or was cancelled; nothing was started.".into(),
        ))
    } else if current != revision {
        Some(("skipped", "superseded".into(), "A newer revision of the schedule replaced this occurrence's terms; nothing was started.".into()))
    } else if state == "paused" {
        Some((
            "skipped",
            "paused".into(),
            "The schedule was paused when this occurrence was due; nothing was started.".into(),
        ))
    } else if now >= ends {
        end_reason = Some(("authority_expired", "The schedule's authority ended."));
        Some(("expired", "authority_expired".into(), "The schedule's authority ended before this occurrence could fire; nothing was started.".into()))
    } else if late && v.try_get::<&str, _>("missed_trigger")? == "skip" {
        Some(("skipped", "missed".into(), "The occurrence was missed (it could not fire within the grace period after its scheduled time) and the approved rule skips missed work; nothing was started.".into()))
    } else {
        None
    };
    let sponsor: Option<String> = v.try_get::<Option<String>, _>("sponsor_id")?;
    if decision.is_none() {
        let sponsor_id = sponsor.clone().ok_or(Problem::Internal)?;
        let role: Option<String> = sqlx::query_scalar(
            "SELECT role FROM memberships WHERE user_id=$1::text::uuid AND state='active'",
        )
        .bind(&sponsor_id)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let occurrence_cap: i64 = v.try_get("occurrence_cap_micros")?;
        let cumulative_cap: i64 = v.try_get("cumulative_cap_micros")?;
        let project: String = r.try_get("project_id")?;
        let context = match v.try_get::<Option<String>, _>("context_session_id")? {
            None => None,
            Some(session) => {
                let current =
                    terms::session_revision(&mut ctx.tx, &session, &project, &sponsor_id).await?;
                let pinned: Option<i32> = v.try_get("context_pinned_revision")?;
                // The authorized boundary: the pinned revision, or the latest at this occurrence.
                let used = match (current, pinned) {
                    (Some(c), Some(p)) if p <= c => Some(p),
                    (Some(c), None) => Some(c),
                    _ => None,
                };
                if let Some(u) = used {
                    used_context = Some((session, u));
                }
                Some(used)
            }
        };
        let cap_left = if cumulative_cap > 0 {
            let spent: i64 = sqlx::query_scalar(
                r#"SELECT coalesce(sum(CASE
                      WHEN s.state = 'admitted' THEN greatest(s.reserved_micros, s.settled_micros + s.outstanding_micros)
                      WHEN s.state = 'reconciliation_required' THEN s.settled_micros + s.outstanding_micros
                      ELSE s.settled_micros END), 0)::bigint
                     FROM routine_occurrences o
                     JOIN admission_requests q ON q.tenant_id=o.tenant_id AND q.run_id=o.run_id
                     JOIN admission_reservations s ON s.tenant_id=q.tenant_id AND s.request_id=q.id AND s.resource_kind='spend'
                    WHERE o.routine_id=$1::text::uuid"#,
            )
            .bind(routine)
            .fetch_one(&mut *ctx.tx)
            .await?;
            Some(cumulative_cap - spent)
        } else {
            None
        };
        decision = refusal(
            role.as_deref(),
            occurrence_cap > 0 || cumulative_cap > 0,
            context,
            cap_left,
        )
        .map(|(s, c, m)| (s, c.to_owned(), m.to_owned()));
        if decision
            .as_ref()
            .is_some_and(|d| d.1 == "cumulative_cap_exhausted")
        {
            end_reason = Some((
                "cumulative_cap_exhausted",
                "The schedule's cumulative spend cap is used up.",
            ));
        }
        if decision.is_none() {
            sqlx::query("SAVEPOINT routine_fire")
                .execute(&mut *ctx.tx)
                .await?;
            let work = Work {
                project,
                agent: r.try_get("agent_id")?,
                title: r.try_get("title")?,
                instruction: v.try_get("instruction")?,
                sponsor: sponsor_id,
                ready: "ready: a recurring schedule approved in advance fired",
            };
            match start(app, &mut ctx, id, occurrence, company, &work).await {
                Ok(pair) => fired = Some(pair),
                Err(e) => {
                    let (status, code, detail) = e.description();
                    if !status.is_client_error() {
                        return Err(e);
                    }
                    let code = if !code.is_empty()
                        && code.len() <= 64
                        && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
                    {
                        code
                    } else {
                        "start_refused"
                    };
                    let detail = format!(
                        "{} Nothing was started.",
                        detail.trim_end_matches(" Nothing was started.")
                    );
                    let code = code.to_owned();
                    sqlx::query("ROLLBACK TO SAVEPOINT routine_fire")
                        .execute(&mut *ctx.tx)
                        .await?;
                    decision = Some(("denied", code, detail));
                }
            }
            sqlx::query("RELEASE SAVEPOINT routine_fire")
                .execute(&mut *ctx.tx)
                .await?;
        }
    }
    let outcome: &'static str = match (&fired, &decision) {
        (Some((task, run)), _) => {
            sqlx::query(
                "UPDATE routine_occurrences SET state='fired', task_id=$2::text::uuid, run_id=$3::text::uuid,
                        late=$4, decided_by=$5::text::uuid, decided_at=clock_timestamp(),
                        claim_token=NULL, claimed_until=NULL,
                        context_session_id=$6::text::uuid, context_session_revision=$7
                  WHERE id=$1::text::uuid",
            )
            .bind(occurrence)
            .bind(task)
            .bind(run)
            .bind(late)
            .bind(&ctx.user)
            .bind(used_context.as_ref().map(|c| &c.0))
            .bind(used_context.as_ref().map(|c| c.1))
            .execute(&mut *ctx.tx)
            .await?;
            event(
                &mut ctx,
                company,
                routine,
                occurrence,
                "fired",
                late.then_some((
                    "catch_up",
                    "Fired late as the one approved catch-up of its recovery window.",
                )),
                attempt,
            )
            .await?;
            "fired"
        }
        (None, Some((st, code, reason))) => {
            sqlx::query(
                "UPDATE routine_occurrences SET state=$2, reason_code=$3, reason=left($4,1000),
                        decided_by=$5::text::uuid, decided_at=clock_timestamp(), claim_token=NULL, claimed_until=NULL
                  WHERE id=$1::text::uuid",
            )
            .bind(occurrence)
            .bind(st)
            .bind(code)
            .bind(reason)
            .bind(&ctx.user)
            .execute(&mut *ctx.tx)
            .await?;
            event(
                &mut ctx,
                company,
                routine,
                occurrence,
                st,
                Some((code, reason)),
                attempt,
            )
            .await?;
            st
        }
        (None, None) => return Err(Problem::Internal),
    };
    // Account for this instant and every already-missed one after it, atomically.
    let advanced = missed.last().copied().unwrap_or(due).max(due);
    sqlx::query("UPDATE routine_schedules SET cursor_at=greatest(cursor_at, $2) WHERE routine_id=$1::text::uuid")
        .bind(routine)
        .bind(advanced.max(cursor))
        .execute(&mut *ctx.tx)
        .await?;
    if let (Some(first), Some(last)) = (missed.first(), missed.last()) {
        Event {
            company,
            routine,
            revision,
            kind: "skipped_interval",
            run: None,
            reason: Some(("missed", "These instants passed while no scheduler could fire them; the approved rule starts none of them.")),
            skipped: Some((missed.len() as i32, *first, *last)),
            catch_up: (outcome == "fired" && late).then_some(due),
        }
        .record(&mut ctx.tx, &ctx.tenant, &ctx.user, "service")
        .await?;
    }
    // The schedule goes on while enabled: the next instant of the revision in force.
    let mut ended = end_reason;
    if ended.is_none() && state == "enabled" {
        let v2 = sqlx::query(super::REVISION)
            .bind(routine)
            .bind(current)
            .fetch_one(&mut *ctx.tx)
            .await?;
        let s2 = stored(&v2)?;
        let ends2: DateTime<Utc> = v2.try_get("ends_at")?;
        let after = advanced.max(cursor);
        if materialize(
            &mut ctx.tx,
            &ctx.tenant,
            company,
            routine,
            current,
            &s2,
            after,
            ends2,
        )
        .await?
        .is_none()
        {
            ended = Some((
                "schedule_complete",
                "The schedule names no further time before its end.",
            ));
        }
    }
    if let Some((code, why)) = ended {
        sqlx::query(
            "UPDATE routines SET state='ended', closed_at=clock_timestamp() WHERE id=$1::text::uuid AND state IN ('enabled','paused')",
        )
        .bind(routine)
        .execute(&mut *ctx.tx)
        .await?;
        Event {
            company,
            routine,
            revision: current,
            kind: "ended",
            run: None,
            reason: Some((code, why)),
            skipped: None,
            catch_up: None,
        }
        .record(&mut ctx.tx, &ctx.tenant, &ctx.user, "service")
        .await?;
    }
    let version: i32 = sqlx::query_scalar("SELECT version FROM routines WHERE id=$1::text::uuid")
        .bind(routine)
        .fetch_one(&mut *ctx.tx)
        .await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: routine,
        kind: "routine",
        version,
    }
    .record_as(
        &mut ctx.tx,
        "service",
        &format!("routine.{outcome}"),
        "RoutineOccurrenceDecided",
        json!({"occurrenceId":occurrence,"revision":revision,"state":outcome,"late":late && outcome == "fired",
               "attempt":attempt,"taskId":fired.as_ref().map(|f| &f.0),"runId":fired.as_ref().map(|f| &f.1),
               "reasonCode":decision.as_ref().map(|d| &d.1),"sponsorId":sponsor,
               "skippedAfter":missed.len(),"contextSessionRevision":used_context.as_ref().map(|c| c.1)}),
        json!({"routineId":routine,"occurrenceId":occurrence,"state":outcome,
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
                id,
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
            "run {run} of a recurring occurrence awaits dispatch recovery: {}",
            e.description().1
        );
    }
    Ok(Some(outcome))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_authority_is_checked_in_order() {
        assert_eq!(
            refusal(None, false, None, None).unwrap().1,
            "sponsor_inactive"
        );
        assert_eq!(
            refusal(Some("auditor"), false, None, None).unwrap().1,
            "sponsor_inactive"
        );
        assert_eq!(
            refusal(Some("admin"), true, None, None).unwrap().1,
            "sponsor_not_owner"
        );
        assert_eq!(
            refusal(Some("member"), false, Some(None), None).unwrap().1,
            "context_access_revoked"
        );
        assert!(refusal(Some("member"), false, Some(Some(3)), None).is_none());
        assert_eq!(
            refusal(Some("owner"), true, None, Some(0)).unwrap().1,
            "cumulative_cap_exhausted"
        );
        assert!(refusal(Some("owner"), true, None, Some(1)).is_none());
        assert!(refusal(Some("member"), false, None, None).is_none());
    }
}
