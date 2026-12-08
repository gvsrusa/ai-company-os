//! `POST /v1/recurring-routines/{routine_id}/run-now`: one manual occurrence of the revision the
//! person saw.
//!
//! The requester's authority is read first under their own access: the sponsor, an owner or an
//! admin of an enabled, unexpired routine whose revision is the one they saw; paid terms need an
//! owner. The occurrence is then decided by the tenant's service principal in one transaction
//! that holds the routine row lock the scheduler takes, rechecks the requester, and applies the
//! scheduler's own checks in the same order (fleet stop, sponsor still active and an owner for
//! paid terms, the continuing conversation still readable by the sponsor, cumulative cap left).
//! It then either creates the task and run through the scheduler's start path and records the
//! occurrence `fired`, or records it `denied` with why. The schedule cursor, the waiting
//! occurrence and the next trigger are not touched. The run's admission applies the routine's
//! bound (`routine_spend_bound`), so manual and scheduled work share one cap ledger.
//!
//! The Idempotency-Key and the request digest are stored on the occurrence: the same key and body
//! returns the same occurrence (200); the same key with another body is refused. A lost response
//! after commit is recovered by retrying with the key; a dispatch not delivered after commit is
//! recovered by the dispatch job.
use super::super::oneshot::{
    fire::{Work, event, start},
    refused,
};
use super::super::recurrence::{company_of, may_manage, refusal, terms};
use super::ledger::{self, SPENT};
use super::{Problem, RequestId, digest, request_key, scope, uuid_param};
use crate::{
    App,
    http::Entity,
    resources::{TenantScope, change::Change, dispatch, input, service_scope},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

fn forbidden() -> Problem {
    refused(
        StatusCode::FORBIDDEN,
        "routine_run_now_forbidden",
        "Only the routine's sponsor, an owner or an admin can run it now. Nothing was started.",
    )
}

fn owner_required() -> Problem {
    refused(
        StatusCode::FORBIDDEN,
        "routine_owner_required",
        "This routine allows paid work, so only an owner can run it now. Nothing was started.",
    )
}

fn conflict(detail: &str) -> Problem {
    Problem::CodedConflict("routine_authority_conflict", detail.to_owned(), None)
}

fn changed() -> Problem {
    refused(
        StatusCode::PRECONDITION_FAILED,
        "routine_terms_changed",
        "The routine's terms changed since they were shown. Open it again and review the terms in force. Nothing was started.",
    )
}

/// Strict `{revision}`: the terms revision the person saw.
fn revision(obj: &serde_json::Map<String, Value>) -> Result<i32, Problem> {
    let mut errors = vec![];
    input::check_keys(obj, &["revision"], &mut errors);
    let r = obj
        .get("revision")
        .filter(|v| v.is_u64())
        .and_then(Value::as_i64)
        .filter(|n| (1..=i64::from(i32::MAX)).contains(n));
    if r.is_none() {
        errors.push(issue(
            "revision",
            "Expected the terms revision shown (>= 1)",
        ));
    }
    match r {
        Some(n) if errors.is_empty() => Ok(n as i32),
        _ => Err(input::invalid(errors)),
    }
}

/// What the requester saw and may do, read under their own access.
struct Seen {
    company: String,
    state: String,
    revision: i32,
    sponsor: Option<String>,
    expired: bool,
    paid: bool,
}

async fn seen(ctx: &mut TenantScope, routine: &str) -> Result<Seen, Problem> {
    let company = company_of(&mut ctx.tx, routine).await?;
    let r = sqlx::query(
        "SELECT r.state, r.revision, v.sponsor_id::text AS sponsor, v.ends_at <= clock_timestamp() AS expired,
                v.occurrence_cap_micros > 0 OR v.cumulative_cap_micros > 0 AS paid
           FROM routines r JOIN routine_revisions v ON v.tenant_id=r.tenant_id AND v.routine_id=r.id
                AND v.revision=r.revision
          WHERE r.id=$1::text::uuid",
    )
    .bind(routine)
    .fetch_one(&mut *ctx.tx)
    .await?;
    Ok(Seen {
        company,
        state: r.try_get("state")?,
        revision: r.try_get("revision")?,
        sponsor: r.try_get("sponsor")?,
        expired: r.try_get("expired")?,
        paid: r.try_get("paid")?,
    })
}

/// The refusal for a requester who may not run this routine now, if any (pure; in order).
fn admissible(role: &str, user: &str, s: &Seen, shown: i32) -> Result<(), Problem> {
    if !may_manage(role, user, s.sponsor.as_deref()) {
        return Err(forbidden());
    }
    if s.state != "enabled" {
        return Err(conflict(&format!(
            "Only an enabled routine can run now; this one is {}. Nothing was started.",
            s.state
        )));
    }
    if s.expired {
        return Err(conflict(
            "The routine's authority has ended, so it cannot run now. Nothing was started.",
        ));
    }
    if s.revision != shown {
        return Err(changed());
    }
    if s.paid && role != "owner" {
        return Err(owner_required());
    }
    Ok(())
}

/// The manual occurrence already recorded for this key, with its request digest.
async fn existing(
    tx: &mut super::Tx,
    routine: &str,
    key: &str,
) -> Result<Option<(String, String)>, Problem> {
    Ok(sqlx::query_as(
        "SELECT id::text, request_digest FROM routine_occurrences
          WHERE routine_id=$1::text::uuid AND request_key=$2",
    )
    .bind(routine)
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?)
}

async fn replay(
    tx: &mut super::Tx,
    routine: &str,
    found: (String, String),
    request: &str,
) -> Result<Value, Problem> {
    if found.1 != request {
        return Err(Problem::KeyReuse);
    }
    Ok(json!({"routineId": routine, "replayed": true,
              "occurrence": ledger::one(tx, routine, &found.0).await?,
              "next": ledger::next(tx, routine).await?}))
}

pub(super) async fn run_now(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(raw): Path<String>,
    req: Request,
) -> Response {
    inner(&app, &id, &raw, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn inner(app: &App, id: &RequestId, raw: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let routine = uuid_param("routineId", raw)?;
    let key = request_key(req.headers())?;
    let shown = revision(input::object(&req)?)?;
    let requester = ctx.user.clone();
    // The same key and body from the same person is the same request.
    let request = digest(
        "routine-run-now v1",
        &json!({"routine": routine, "requester": requester, "revision": shown}),
    );
    // Phase 1, as the requester: visibility, authority and a replay of a recorded request.
    let s = seen(&mut ctx, &routine).await?;
    if let Some(found) = existing(&mut ctx.tx, &routine, &key).await? {
        let body = replay(&mut ctx.tx, &routine, found, &request).await?;
        ctx.tx.commit().await?;
        return Ok((StatusCode::OK, Entity(body)).into_response());
    }
    admissible(&ctx.role, &ctx.user, &s, shown)?;
    let tenant = ctx.tenant.clone();
    ctx.tx.commit().await?;

    // Phase 2, as the tenant's service principal under the scheduler's routine lock.
    let mut svc = service_scope(app.db.begin().await?, tenant).await?;
    let r = sqlx::query(
        "SELECT r.state, r.revision, r.project_id::text, r.agent_id::text, r.title,
                (SELECT stopped FROM platform_stop_state()) AS fleet_stopped
           FROM routines r WHERE r.id=$1::text::uuid AND r.kind='recurring' FOR UPDATE",
    )
    .bind(&routine)
    .fetch_optional(&mut *svc.tx)
    .await?
    .ok_or(Problem::Internal)?;
    if let Some(found) = existing(&mut svc.tx, &routine, &key).await? {
        let body = replay(&mut svc.tx, &routine, found, &request).await?;
        svc.tx.commit().await?;
        return Ok((StatusCode::OK, Entity(body)).into_response());
    }
    let v = sqlx::query(super::super::recurrence::REVISION)
        .bind(&routine)
        .bind(r.try_get::<i32, _>("revision")?)
        .fetch_one(&mut *svc.tx)
        .await?;
    let requester_role: Option<String> = sqlx::query_scalar(
        "SELECT role FROM memberships WHERE user_id=$1::text::uuid AND state='active'",
    )
    .bind(&requester)
    .fetch_optional(&mut *svc.tx)
    .await?;
    let ends: chrono::DateTime<chrono::Utc> = v.try_get("ends_at")?;
    let now: chrono::DateTime<chrono::Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&mut *svc.tx)
        .await?;
    let sponsor: Option<String> = v.try_get("sponsor_id")?;
    let occurrence_cap: i64 = v.try_get("occurrence_cap_micros")?;
    let cumulative_cap: i64 = v.try_get("cumulative_cap_micros")?;
    let paid = occurrence_cap > 0 || cumulative_cap > 0;
    // The requester's authority again, now that the routine is locked.
    admissible(
        requester_role.as_deref().unwrap_or(""),
        &requester,
        &Seen {
            company: s.company.clone(),
            state: r.try_get("state")?,
            revision: r.try_get("revision")?,
            sponsor: sponsor.clone(),
            expired: ends <= now,
            paid,
        },
        shown,
    )?;
    if r.try_get::<Option<bool>, _>("fleet_stopped")? == Some(true) {
        return Err(conflict(
            "The platform's fleet stop is in effect, so no new work starts. Nothing was started.",
        ));
    }
    let company = s.company;
    let project: String = r.try_get("project_id")?;
    let sponsor_id = sponsor.clone().ok_or(Problem::Internal)?;
    let sponsor_role: Option<String> = sqlx::query_scalar(
        "SELECT role FROM memberships WHERE user_id=$1::text::uuid AND state='active'",
    )
    .bind(&sponsor_id)
    .fetch_optional(&mut *svc.tx)
    .await?;
    // The scheduler's checks, in its order (19b `refusal`).
    let mut used_context: Option<(String, i32)> = None;
    let context = match v.try_get::<Option<String>, _>("context_session_id")? {
        None => None,
        Some(session) => {
            let current =
                terms::session_revision(&mut svc.tx, &session, &project, &sponsor_id).await?;
            let pinned: Option<i32> = v.try_get("context_pinned_revision")?;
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
        let spent: i64 = sqlx::query_scalar(SPENT)
            .bind(&routine)
            .fetch_one(&mut *svc.tx)
            .await?;
        Some(cumulative_cap - spent)
    } else {
        None
    };
    let mut decision: Option<(&'static str, String, String)> =
        refusal(sponsor_role.as_deref(), paid, context, cap_left).map(|(st, c, m)| {
            let m = m.replace("schedule", "routine");
            let m = if c == "cumulative_cap_exhausted" {
                "The routine's cumulative spend cap is used up; nothing was started.".to_owned()
            } else {
                m
            };
            (st, c.to_owned(), m)
        });
    let occurrence = uuid::Uuid::new_v4().to_string();
    let mut fired: Option<(String, String)> = None;
    if decision.is_none() {
        sqlx::query("SAVEPOINT routine_run_now")
            .execute(&mut *svc.tx)
            .await?;
        let work = Work {
            project,
            agent: r.try_get("agent_id")?,
            title: r.try_get("title")?,
            instruction: v.try_get("instruction")?,
            sponsor: sponsor_id.clone(),
            ready: "ready: a person ran an approved recurring routine now",
        };
        match start(app, &mut svc, id, &occurrence, &company, &work).await {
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
                sqlx::query("ROLLBACK TO SAVEPOINT routine_run_now")
                    .execute(&mut *svc.tx)
                    .await?;
                decision = Some(("denied", code, detail));
            }
        }
        sqlx::query("RELEASE SAVEPOINT routine_run_now")
            .execute(&mut *svc.tx)
            .await?;
    }
    let state: &'static str = if fired.is_some() { "fired" } else { "denied" };
    sqlx::query(
        "INSERT INTO routine_occurrences (id, tenant_id, company_id, routine_id, routine_revision, due_at,
            state, task_id, run_id, reason_code, reason, decided_by, decided_at, origin, request_key,
            request_digest, requested_by, context_session_id, context_session_revision)
         VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4::text::uuid, $5, clock_timestamp(),
                 $6, $7::text::uuid, $8::text::uuid, $9, left($10,1000), $11::text::uuid, clock_timestamp(),
                 'manual', $12, $13, $14::text::uuid, $15::text::uuid, $16)",
    )
    .bind(&occurrence)
    .bind(&svc.tenant)
    .bind(&company)
    .bind(&routine)
    .bind(shown)
    .bind(state)
    .bind(fired.as_ref().map(|f| &f.0))
    .bind(fired.as_ref().map(|f| &f.1))
    .bind(decision.as_ref().map(|d| &d.1))
    .bind(decision.as_ref().map(|d| &d.2))
    .bind(&svc.user)
    .bind(&key)
    .bind(&request)
    .bind(&requester)
    .bind(
        fired
            .as_ref()
            .and(used_context.as_ref())
            .map(|c| c.0.clone()),
    )
    .bind(fired.as_ref().and(used_context.as_ref()).map(|c| c.1))
    .execute(&mut *svc.tx)
    .await?;
    event(
        &mut svc,
        &company,
        &routine,
        &occurrence,
        state,
        Some(match &decision {
            Some((_, code, reason)) => (code.as_str(), reason.as_str()),
            None => (
                "manual",
                "Started now at a person's request; the schedule is unchanged.",
            ),
        }),
        0,
    )
    .await?;
    let version: i32 = sqlx::query_scalar("SELECT version FROM routines WHERE id=$1::text::uuid")
        .bind(&routine)
        .fetch_one(&mut *svc.tx)
        .await?;
    Change {
        tenant: &svc.tenant,
        user: &svc.user,
        id,
        key: &routine,
        kind: "routine",
        version,
    }
    .record_as(
        &mut svc.tx,
        "service",
        &format!("routine.manual_{state}"),
        "RoutineOccurrenceDecided",
        json!({"occurrenceId":occurrence,"revision":shown,"state":state,"origin":"manual",
               "requestedBy":requester,"taskId":fired.as_ref().map(|f| &f.0),
               "runId":fired.as_ref().map(|f| &f.1),"reasonCode":decision.as_ref().map(|d| &d.1),
               "sponsorId":sponsor,"contextSessionRevision":used_context.as_ref().map(|c| c.1)}),
        json!({"routineId":routine,"occurrenceId":occurrence,"state":state,
               "runId":fired.as_ref().map(|f| &f.1)}),
    )
    .await?;
    let body = json!({"routineId": routine, "replayed": false,
                      "occurrence": ledger::one(&mut svc.tx, &routine, &occurrence).await?,
                      "next": ledger::next(&mut svc.tx, &routine).await?});
    let (tenant, user) = (svc.tenant.clone(), svc.user.clone());
    svc.tx.commit().await?;
    if let (Some((_, run)), Some(work_key)) = (fired, app.work_key.as_deref())
        && let Err(e) = (dispatch::Dispatcher {
            db: &app.db,
            execution: &app.execution,
            signing_key: work_key.as_bytes(),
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
            "run {run} of a manual routine occurrence awaits dispatch recovery: {}",
            e.description().1
        );
    }
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seen(state: &str, revision: i32, expired: bool, paid: bool) -> Seen {
        Seen {
            company: "c".into(),
            state: state.into(),
            revision,
            sponsor: Some("u1".into()),
            expired,
            paid,
        }
    }
    fn code(r: Result<(), Problem>) -> &'static str {
        match r {
            Ok(()) => "ok",
            Err(e) => e.description().1,
        }
    }

    #[test]
    fn the_requester_is_checked_in_order() {
        assert_eq!(
            code(admissible(
                "member",
                "u1",
                &seen("enabled", 2, false, false),
                2
            )),
            "ok"
        );
        assert_eq!(
            code(admissible(
                "member",
                "u2",
                &seen("enabled", 2, false, false),
                2
            )),
            "routine_run_now_forbidden"
        );
        assert_eq!(
            code(admissible(
                "auditor",
                "u1",
                &seen("enabled", 2, false, false),
                2
            )),
            "routine_run_now_forbidden"
        );
        assert_eq!(
            code(admissible(
                "admin",
                "u2",
                &seen("paused", 2, false, false),
                2
            )),
            "routine_authority_conflict"
        );
        assert_eq!(
            code(admissible(
                "admin",
                "u2",
                &seen("enabled", 2, true, false),
                2
            )),
            "routine_authority_conflict"
        );
        assert_eq!(
            code(admissible(
                "admin",
                "u2",
                &seen("enabled", 3, false, false),
                2
            )),
            "routine_terms_changed"
        );
        assert_eq!(
            code(admissible(
                "admin",
                "u2",
                &seen("enabled", 2, false, true),
                2
            )),
            "routine_owner_required"
        );
        assert_eq!(
            code(admissible(
                "owner",
                "u2",
                &seen("enabled", 2, false, true),
                2
            )),
            "ok"
        );
    }

    #[test]
    fn the_body_names_only_the_revision_shown() {
        let ok = json!({"revision": 3});
        assert_eq!(revision(ok.as_object().unwrap()).ok(), Some(3));
        for bad in [
            json!({}),
            json!({"revision": 0}),
            json!({"revision": 1.5}),
            json!({"revision": 1, "extra": true}),
            json!({"revision": "1"}),
        ] {
            assert!(revision(bad.as_object().unwrap()).is_err(), "{bad}");
        }
    }
}
