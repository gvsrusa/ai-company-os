//! ADR-0231 addendum (Cowork 19b): approve recurrence and reconcile missed triggers within the
//! sponsor's cap.
//!
//! - `POST /v1/companies/{company_id}/recurring-routines/preview`: a five-field cron in an IANA
//!   zone or a fixed interval from an anchor, the upcoming local and UTC instants, how DST gaps
//!   and folds treat them before the end, context, caps and blockers. Nothing is written.
//! - `POST /v1/companies/{company_id}/recurring-routines`: approve the previewed terms (same
//!   basis, else 412) and materialize the first occurrence. Positive caps need an owner.
//! - `GET /v1/companies/{company_id}/recurring-routines`, `GET /v1/recurring-routines/{id}`: the
//!   schedule in force, its revisions, the occurrence ledger with task/run links and history.
//! - `POST /v1/recurring-routines/{id}/revisions` (If-Match): a new approved revision; the
//!   waiting occurrence of the old one is cancelled as superseded.
//! - `POST /v1/recurring-routines/{id}/approval` (If-Match): a person activates an agent's draft.
//! - `POST …/pause`, `GET …/resume-preview`, `POST …/resume` (If-Match): pause, see what happens
//!   to the instants missed meanwhile (skipped, or one approved catch-up), resume.
//! - `POST …/cancel` (If-Match): end the authority (or reject a draft).
//! - `POST /v1/agent-runs/{run_id}/routine-proposals` (run envelope): an agent proposes a draft.
//! - `decide`: the shared `fire-routines` pass hands each recurring occurrence here.
pub(in crate::resources::routines) mod cron;
mod fire;
mod propose;
mod read;
pub(in crate::resources::routines) mod schedule;
pub(in crate::resources::routines) mod terms;
pub(in crate::resources::routines) mod write;
pub(in crate::resources::routines) use fire::{decide, refusal};

/// One revision's terms and approval (uuids as text), by routine and revision number.
pub(in crate::resources::routines) const REVISION: &str =
    "SELECT instruction, schedule_kind, cron, interval_seconds, anchor_local,
       anchor_at, anchor_offset_seconds, time_zone, fold, ends_at, missed_trigger, context_kind,
       context_session_id::text AS context_session_id, context_boundary, context_pinned_revision,
       occurrence_cap_micros, cumulative_cap_micros, created_by::text AS created_by,
       sponsor_id::text AS sponsor_id, sponsor_role, preview_basis
  FROM routine_revisions WHERE routine_id=$1::text::uuid AND revision=$2";

use super::super::{Tx, scope, uuid_param};
use super::oneshot::{disposition, refused, terms::iso};
use crate::{App, http::Problem};
use axum::{
    Router,
    routing::{get, post},
};
use chrono::{DateTime, Duration, Utc};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/recurring-routines/preview",
            post(write::preview),
        )
        .route(
            "/v1/companies/{company_id}/recurring-routines",
            get(read::list).post(write::create),
        )
        .route("/v1/recurring-routines/{routine_id}", get(read::detail))
        .route(
            "/v1/recurring-routines/{routine_id}/revisions",
            post(write::revise),
        )
        .route(
            "/v1/recurring-routines/{routine_id}/approval",
            post(write::approve_draft),
        )
        .route(
            "/v1/recurring-routines/{routine_id}/pause",
            post(write::pause),
        )
        .route(
            "/v1/recurring-routines/{routine_id}/resume-preview",
            get(write::resume_preview),
        )
        .route(
            "/v1/recurring-routines/{routine_id}/resume",
            post(write::resume),
        )
        .route(
            "/v1/recurring-routines/{routine_id}/cancel",
            post(write::cancel),
        )
        .route(
            "/v1/agent-runs/{run_id}/routine-proposals",
            post(propose::propose),
        )
}

/// Occurrences at least 15 minutes apart (a schedule is not a polling loop).
pub(crate) const MIN_SPACING_SECONDS: i64 = 900;
/// The longest fixed interval (92 days) and authority window (366 days, as a one-shot lead).
pub(crate) const MAX_INTERVAL_SECONDS: i64 = 92 * 86_400;
pub(crate) const MAX_AUTHORITY_DAYS: i64 = 366;
/// Pilot ceiling of a routine's cumulative cap ($100); the company's $10 per rolling 24 h and
/// $1 per occurrence still bound every admission (DECISIONS §2).
pub(crate) const MAX_CUMULATIVE_MICROS: i64 = 100_000_000;
/// Most routines one list returns, and occurrences one ledger shows (newest first).
const LIST_MAX: i64 = 200;
const LEDGER_MAX: i64 = 50;

/// ISO-8601 UTC text of a timestamp column, as a static SQL fragment.
macro_rules! iso_sql {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}

/// One row per recurring routine of the company (or the one routine): identity, authority, the
/// revision in force, the cursor, the waiting occurrence and the latest decided one. Every table
/// is read under the caller's RLS.
const ROUTINES: &str = concat!(
    "SELECT r.id::text, r.company_id::text, r.project_id::text, r.agent_id::text, r.title, r.state,
       r.revision, r.version, r.proposed_by_run_id::text AS proposed_by_run_id, ",
    iso_sql!("r.created_at"),
    " AS created_at, ",
    iso_sql!("r.closed_at"),
    " AS closed_at, r.cancelled_by::text, ",
    iso_sql!("r.cancelled_at"),
    " AS cancelled_at, p.name AS project_name, a.name AS agent_name,
       v.instruction, v.schedule_kind, v.cron, v.interval_seconds, v.anchor_local, v.anchor_at,
       v.anchor_offset_seconds, v.time_zone, v.fold, v.ends_at, v.missed_trigger,
       v.context_kind, v.context_session_id::text AS context_session_id, v.context_boundary,
       v.context_pinned_revision, v.occurrence_cap_micros, v.cumulative_cap_micros,
       v.sponsor_id::text AS sponsor_id, v.sponsor_role, v.preview_basis,
       v.approved_preview::text AS approved_preview, ",
    iso_sql!("v.approved_at"),
    " AS approved_at, s.cursor_at,
       n.id::text AS next_id, n.due_at AS next_due_at, n.routine_revision AS next_revision,
       l.id::text AS last_id, l.due_at AS last_due_at, l.state AS last_state,
       l.run_state AS last_run_state, l.admission_state AS last_admission_state,
       l.spend_state AS last_spend_state
  FROM routines r
  JOIN projects p ON p.tenant_id=r.tenant_id AND p.id=r.project_id
  JOIN agents a ON a.tenant_id=r.tenant_id AND a.id=r.agent_id
  JOIN routine_revisions v ON v.tenant_id=r.tenant_id AND v.routine_id=r.id AND v.revision=r.revision
  LEFT JOIN routine_schedules s ON s.tenant_id=r.tenant_id AND s.routine_id=r.id
  LEFT JOIN LATERAL (SELECT o.id, o.due_at, o.routine_revision FROM routine_occurrences o
                      WHERE o.tenant_id=r.tenant_id AND o.routine_id=r.id AND o.state='scheduled') n ON true
  LEFT JOIN LATERAL (SELECT o.id, o.due_at, o.state, ar.state AS run_state, q.state AS admission_state,
                            x.state AS spend_state
                       FROM routine_occurrences o
                       LEFT JOIN agent_runs ar ON ar.tenant_id=o.tenant_id AND ar.id=o.run_id
                       LEFT JOIN admission_requests q ON q.tenant_id=o.tenant_id AND q.run_id=o.run_id
                       LEFT JOIN admission_reservations x ON x.tenant_id=q.tenant_id AND x.request_id=q.id
                            AND x.resource_kind='spend'
                      WHERE o.tenant_id=r.tenant_id AND o.routine_id=r.id AND o.state<>'scheduled'
                      ORDER BY o.due_at DESC, o.id DESC LIMIT 1) l ON true
 WHERE r.company_id=$1::text::uuid AND r.kind='recurring' AND ($2::text IS NULL OR r.id=$2::text::uuid)
 ORDER BY r.created_at DESC, r.id DESC LIMIT $3"
);

pub(in crate::resources::routines) async fn rows(
    tx: &mut Tx,
    company: &str,
    routine: Option<&str>,
    limit: i64,
) -> Result<Vec<sqlx::postgres::PgRow>, Problem> {
    Ok(sqlx::query(ROUTINES)
        .bind(company)
        .bind(routine)
        .bind(limit)
        .fetch_all(&mut **tx)
        .await?)
}

fn opt_iso(t: Option<DateTime<Utc>>) -> Value {
    t.map_or(Value::Null, |t| json!(iso(t)))
}

/// The schedule of a revision row as stored (the approved anchor instant, not re-resolved).
fn stored(r: &sqlx::postgres::PgRow) -> Result<schedule::Schedule, Problem> {
    use super::oneshot::terms::Fold;
    let rule = match r.try_get::<&str, _>("schedule_kind")? {
        "cron" => schedule::Rule::Cron(
            cron::Cron::parse(r.try_get::<&str, _>("cron")?).map_err(|_| Problem::Internal)?,
        ),
        _ => schedule::Rule::Interval {
            seconds: i64::from(r.try_get::<i32, _>("interval_seconds")?),
            anchor: r.try_get("anchor_at")?,
        },
    };
    Ok(schedule::Schedule {
        rule,
        zone: r.try_get("time_zone")?,
        fold: if r.try_get::<&str, _>("fold")? == "later" {
            Fold::Later
        } else {
            Fold::Earlier
        },
    })
}

/// The revision's terms as shown (schedule, end, rule, context, caps).
fn terms_json(r: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    let schedule = match r.try_get::<&str, _>("schedule_kind")? {
        "cron" => json!({"kind":"cron","expression":r.try_get::<String,_>("cron")?}),
        _ => json!({"kind":"interval","everySeconds":r.try_get::<i32,_>("interval_seconds")?,
            "anchorLocalTime": r.try_get::<chrono::NaiveDateTime,_>("anchor_local")?.format("%Y-%m-%dT%H:%M").to_string(),
            "anchorAt": iso(r.try_get("anchor_at")?),
            "anchorUtcOffsetSeconds": r.try_get::<i32,_>("anchor_offset_seconds")?}),
    };
    let context = match r.try_get::<Option<String>, _>("context_session_id")? {
        None => json!({"kind":"fresh"}),
        Some(s) => json!({"kind":"continuing","sessionId":s,
            "boundary":r.try_get::<Option<String>,_>("context_boundary")?,
            "pinnedRevision":r.try_get::<Option<i32>,_>("context_pinned_revision")?}),
    };
    Ok(json!({
        "instruction": r.try_get::<String,_>("instruction")?,
        "schedule": schedule,
        "timeZone": r.try_get::<String,_>("time_zone")?,
        "fold": r.try_get::<String,_>("fold")?,
        "endsAt": iso(r.try_get("ends_at")?),
        "missedTrigger": r.try_get::<String,_>("missed_trigger")?,
        "context": context,
        "occurrenceCapMicros": r.try_get::<i64,_>("occurrence_cap_micros")?,
        "cumulativeCapMicros": r.try_get::<i64,_>("cumulative_cap_micros")?,
    }))
}

pub(in crate::resources::routines) fn summary(r: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    let sponsor = match r.try_get::<Option<String>, _>("sponsor_id")? {
        None => Value::Null,
        Some(id) => json!({"userId": id, "role": r.try_get::<Option<String>,_>("sponsor_role")?,
                           "approvedAt": r.try_get::<Option<String>,_>("approved_at")?}),
    };
    let last = match r.try_get::<Option<String>, _>("last_id")? {
        None => Value::Null,
        Some(id) => {
            let state: String = r.try_get("last_state")?;
            json!({"id": id, "dueAt": iso(r.try_get("last_due_at")?), "state": state,
                   "disposition": disposition(&state, r.try_get("last_run_state")?,
                        r.try_get("last_admission_state")?, r.try_get("last_spend_state")?)})
        }
    };
    let next = match r.try_get::<Option<String>, _>("next_id")? {
        None => Value::Null,
        Some(id) => json!({"id": id, "dueAt": iso(r.try_get("next_due_at")?),
                           "revision": r.try_get::<i32,_>("next_revision")?}),
    };
    Ok(json!({
        "id": r.try_get::<String,_>("id")?,
        "companyId": r.try_get::<String,_>("company_id")?,
        "kind": "recurring",
        "title": r.try_get::<String,_>("title")?,
        "project": {"id": r.try_get::<String,_>("project_id")?, "name": r.try_get::<String,_>("project_name")?},
        "employee": {"id": r.try_get::<String,_>("agent_id")?, "name": r.try_get::<String,_>("agent_name")?},
        "authority": r.try_get::<String,_>("state")?,
        "revision": r.try_get::<i32,_>("revision")?,
        "terms": terms_json(r)?,
        "sponsor": sponsor,
        "origin": match r.try_get::<Option<String>,_>("proposed_by_run_id")? {
            None => json!({"kind": "person", "runId": null}),
            Some(run) => json!({"kind": "agent", "runId": run}),
        },
        "next": next,
        "lastOccurrence": last,
        "version": r.try_get::<i32,_>("version")?,
        "createdAt": r.try_get::<String,_>("created_at")?,
    }))
}

/// Who manages an approved schedule: its current sponsor, an owner or an admin.
pub(in crate::resources::routines) fn may_manage(
    role: &str,
    user: &str,
    sponsor: Option<&str>,
) -> bool {
    matches!(role, "owner" | "admin") || (role == "member" && sponsor == Some(user))
}

/// What the viewer may do now (the API enforces the same rules).
pub(super) fn viewer(
    role: &str,
    user: &str,
    sponsor: Option<&str>,
    authority: &str,
    ended: bool,
) -> Value {
    let manage = may_manage(role, user, sponsor);
    let person = matches!(role, "owner" | "admin" | "member");
    json!({
        "canApprove": authority == "draft" && person && !ended,
        "canPause": authority == "enabled" && manage,
        "canResume": authority == "paused" && manage && !ended,
        "canRevise": matches!(authority, "enabled" | "paused") && manage && !ended,
        "canCancel": (authority == "draft" && person) || (matches!(authority, "enabled" | "paused") && manage),
    })
}

/// The schedule record: terms in force, sponsor, authority, the cursor and the next instants,
/// cumulative spend, the occurrence ledger with task/run/admission links, revisions and history.
pub(in crate::resources::routines) async fn view(
    tx: &mut Tx,
    company: &str,
    routine: &str,
    user: &str,
    role: &str,
) -> Result<Value, Problem> {
    let r = rows(tx, company, Some(routine), 1)
        .await?
        .pop()
        .ok_or(Problem::Missing)?;
    let mut dto = summary(&r)?;
    let now: DateTime<Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&mut **tx)
        .await?;
    let authority: String = r.try_get("state")?;
    let ends: DateTime<Utc> = r.try_get("ends_at")?;
    let cursor: Option<DateTime<Utc>> = r.try_get("cursor_at")?;
    let s = stored(&r)?;
    let fold = s.fold;
    // The next instants the schedule names: after the cursor while enabled, else after now.
    let after = match (authority.as_str(), cursor) {
        ("enabled", Some(c)) => c,
        _ => now,
    };
    let upcoming: Vec<Value> = if matches!(authority.as_str(), "ended" | "cancelled") {
        vec![]
    } else {
        schedule::instants(tx, &s, after, Some(ends - Duration::milliseconds(1)), 5)
            .await?
            .instants
            .iter()
            .map(|i| i.json(fold))
            .collect()
    };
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
    .fetch_one(&mut **tx)
    .await?;
    let ledger: Vec<Value> = sqlx::query(concat!(
        "SELECT o.id::text, o.routine_revision, o.due_at, o.state, o.late, o.claim_count,
                o.reason_code, o.reason, o.task_id::text AS task_id, o.run_id::text AS run_id,
                o.context_session_id::text AS context_session_id, o.context_session_revision,
                o.decided_by::text AS decided_by, ",
        iso_sql!("o.decided_at"),
        " AS decided_at, (o.due_at AT TIME ZONE v.time_zone) AS local_due,
                ar.state AS run_state, ar.outcome AS run_outcome, q.id::text AS admission_id,
                q.state AS admission_state, q.reason AS admission_reason, x.state AS spend_state,
                x.reserved_micros, x.settled_micros, x.outstanding_micros
           FROM routine_occurrences o
           JOIN routine_revisions v ON v.tenant_id=o.tenant_id AND v.routine_id=o.routine_id
                AND v.revision=o.routine_revision
           LEFT JOIN agent_runs ar ON ar.tenant_id=o.tenant_id AND ar.id=o.run_id
           LEFT JOIN admission_requests q ON q.tenant_id=o.tenant_id AND q.run_id=o.run_id
           LEFT JOIN admission_reservations x ON x.tenant_id=q.tenant_id AND x.request_id=q.id
                AND x.resource_kind='spend'
          WHERE o.routine_id=$1::text::uuid
          ORDER BY o.due_at DESC, o.id DESC LIMIT $2"
    ))
    .bind(routine)
    .bind(LEDGER_MAX)
    .fetch_all(&mut **tx)
    .await?
    .iter()
    .map(|o| {
        let state: String = o.try_get("state")?;
        let admission = match o.try_get::<Option<String>, _>("admission_id")? {
            None => Value::Null,
            Some(id) => json!({"requestId": id, "state": o.try_get::<Option<String>,_>("admission_state")?,
                "reason": o.try_get::<Option<String>,_>("admission_reason")?,
                "reservedMicros": o.try_get::<Option<i64>,_>("reserved_micros")?.unwrap_or(0),
                "settledMicros": o.try_get::<Option<i64>,_>("settled_micros")?.unwrap_or(0),
                "outstandingMicros": o.try_get::<Option<i64>,_>("outstanding_micros")?.unwrap_or(0)}),
        };
        let run = match o.try_get::<Option<String>, _>("run_state")? {
            None => Value::Null,
            Some(s) => json!({"state": s, "outcome": o.try_get::<Option<String>,_>("run_outcome")?}),
        };
        let context = match o.try_get::<Option<String>, _>("context_session_id")? {
            None => Value::Null,
            Some(s) => json!({"sessionId": s, "revision": o.try_get::<Option<i32>,_>("context_session_revision")?}),
        };
        Ok(json!({
            "id": o.try_get::<String,_>("id")?,
            "revision": o.try_get::<i32,_>("routine_revision")?,
            "dueAt": iso(o.try_get("due_at")?),
            "localTime": o.try_get::<chrono::NaiveDateTime,_>("local_due")?.format("%Y-%m-%dT%H:%M").to_string(),
            "state": state,
            "disposition": disposition(&state, o.try_get("run_state")?, o.try_get("admission_state")?, o.try_get("spend_state")?),
            "late": o.try_get::<bool,_>("late")?,
            "attempts": o.try_get::<i32,_>("claim_count")?,
            "reasonCode": o.try_get::<Option<String>,_>("reason_code")?,
            "reason": o.try_get::<Option<String>,_>("reason")?,
            "decidedBy": o.try_get::<Option<String>,_>("decided_by")?,
            "decidedAt": o.try_get::<Option<String>,_>("decided_at")?,
            "taskId": o.try_get::<Option<String>,_>("task_id")?,
            "runId": o.try_get::<Option<String>,_>("run_id")?,
            "context": context,
            "run": run,
            "admission": admission,
        }))
    })
    .collect::<Result<_, Problem>>()?;
    let revisions: Vec<Value> = sqlx::query(concat!(
        "SELECT revision, created_by::text AS created_by, proposed_by_run_id::text AS run,
                proposed_by_agent_id::text AS agent, sponsor_id::text AS sponsor, sponsor_role, ",
        iso_sql!("approved_at"),
        " AS approved_at, ",
        iso_sql!("created_at"),
        " AS created_at FROM routine_revisions WHERE routine_id=$1::text::uuid ORDER BY revision"
    ))
    .bind(routine)
    .fetch_all(&mut **tx)
    .await?
    .iter()
    .map(|v| {
        Ok(json!({
            "revision": v.try_get::<i32,_>("revision")?,
            "createdAt": v.try_get::<String,_>("created_at")?,
            "createdBy": v.try_get::<Option<String>,_>("created_by")?,
            "proposedByRunId": v.try_get::<Option<String>,_>("run")?,
            "proposedByAgentId": v.try_get::<Option<String>,_>("agent")?,
            "sponsor": match v.try_get::<Option<String>,_>("sponsor")? {
                None => Value::Null,
                Some(s) => json!({"userId": s, "role": v.try_get::<Option<String>,_>("sponsor_role")?}),
            },
            "approvedAt": v.try_get::<Option<String>,_>("approved_at")?,
        }))
    })
    .collect::<Result<_, Problem>>()?;
    let history: Vec<Value> = sqlx::query(concat!(
        "SELECT id::text, revision, kind, actor_type, actor_id::text, run_id::text, reason_code, reason,
                skipped_count, ",
        iso_sql!("skipped_from"),
        " AS skipped_from, ",
        iso_sql!("skipped_through"),
        " AS skipped_through, ",
        iso_sql!("catch_up_due_at"),
        " AS catch_up_due_at, ",
        iso_sql!("created_at"),
        " AS at FROM routine_schedule_events WHERE routine_id=$1::text::uuid
          ORDER BY created_at, id LIMIT 200"
    ))
    .bind(routine)
    .fetch_all(&mut **tx)
    .await?
    .iter()
    .map(|e| {
        Ok(json!({
            "id": e.try_get::<String,_>("id")?,
            "revision": e.try_get::<i32,_>("revision")?,
            "kind": e.try_get::<String,_>("kind")?,
            "at": e.try_get::<String,_>("at")?,
            "actorType": e.try_get::<String,_>("actor_type")?,
            "actorId": e.try_get::<String,_>("actor_id")?,
            "runId": e.try_get::<Option<String>,_>("run_id")?,
            "reasonCode": e.try_get::<Option<String>,_>("reason_code")?,
            "reason": e.try_get::<Option<String>,_>("reason")?,
            "skippedCount": e.try_get::<Option<i32>,_>("skipped_count")?,
            "skippedFrom": e.try_get::<Option<String>,_>("skipped_from")?,
            "skippedThrough": e.try_get::<Option<String>,_>("skipped_through")?,
            "catchUpDueAt": e.try_get::<Option<String>,_>("catch_up_due_at")?,
        }))
    })
    .collect::<Result<_, Problem>>()?;
    let approved: Value = match r.try_get::<Option<&str>, _>("approved_preview")? {
        None => Value::Null,
        Some(t) => serde_json::from_str(t).map_err(|_| Problem::Internal)?,
    };
    let sponsor: Option<String> = r.try_get("sponsor_id")?;
    let o = dto.as_object_mut().ok_or(Problem::Internal)?;
    o.insert(
        "previewBasis".into(),
        json!(r.try_get::<Option<String>, _>("preview_basis")?),
    );
    o.insert("approvedPreview".into(), approved);
    o.insert("cursorAt".into(), opt_iso(cursor));
    o.insert("expired".into(), json!(ends <= now));
    o.insert("upcoming".into(), json!(upcoming));
    o.insert("spentMicros".into(), json!(spent));
    o.insert(
        "closedAt".into(),
        json!(r.try_get::<Option<String>, _>("closed_at")?),
    );
    o.insert(
        "cancelledBy".into(),
        json!(r.try_get::<Option<String>, _>("cancelled_by")?),
    );
    o.insert(
        "cancelledAt".into(),
        json!(r.try_get::<Option<String>, _>("cancelled_at")?),
    );
    o.insert("occurrences".into(), json!(ledger));
    o.insert("revisions".into(), json!(revisions));
    o.insert("history".into(), json!(history));
    o.insert(
        "viewer".into(),
        viewer(role, user, sponsor.as_deref(), &authority, ends <= now),
    );
    Ok(dto)
}

/// The routine's company, for a recurring routine the caller can see (404 otherwise).
pub(in crate::resources::routines) async fn company_of(
    tx: &mut Tx,
    routine: &str,
) -> Result<String, Problem> {
    sqlx::query_scalar(
        "SELECT company_id::text FROM routines WHERE id=$1::text::uuid AND kind='recurring'",
    )
    .bind(routine)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)
}

/// Record one authority event or skipped interval of a schedule.
pub(in crate::resources::routines) struct Event<'a> {
    pub company: &'a str,
    pub routine: &'a str,
    pub revision: i32,
    pub kind: &'a str,
    pub run: Option<&'a str>,
    pub reason: Option<(&'a str, &'a str)>,
    pub skipped: Option<(i32, DateTime<Utc>, DateTime<Utc>)>,
    pub catch_up: Option<DateTime<Utc>>,
}

impl Event<'_> {
    pub(in crate::resources::routines) async fn record(
        &self,
        tx: &mut Tx,
        tenant: &str,
        user: &str,
        role: &str,
    ) -> Result<(), Problem> {
        sqlx::query(
            "INSERT INTO routine_schedule_events (tenant_id, company_id, routine_id, revision, kind, actor_type,
                actor_id, run_id, reason_code, reason, skipped_count, skipped_from, skipped_through, catch_up_due_at)
             VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4, $5, $6, $7::text::uuid, $8::text::uuid,
                     $9, left($10,1000), $11, $12, $13, $14)",
        )
        .bind(tenant)
        .bind(self.company)
        .bind(self.routine)
        .bind(self.revision)
        .bind(self.kind)
        .bind(if role == "service" { "service" } else { "human" })
        .bind(user)
        .bind(self.run)
        .bind(self.reason.map(|r| r.0))
        .bind(self.reason.map(|r| r.1))
        .bind(self.skipped.map(|s| s.0))
        .bind(self.skipped.map(|s| s.1))
        .bind(self.skipped.map(|s| s.2))
        .bind(self.catch_up)
        .execute(&mut **tx)
        .await?;
        Ok(())
    }
}

/// Materialize the routine's next occurrence: the first instant of `s` strictly after `after`
/// and before `ends`, for `revision`. Returns its due instant, or None when the schedule names
/// no further instant before the end.
#[allow(clippy::too_many_arguments)]
pub(in crate::resources::routines) async fn materialize(
    tx: &mut Tx,
    tenant: &str,
    company: &str,
    routine: &str,
    revision: i32,
    s: &schedule::Schedule,
    after: DateTime<Utc>,
    ends: DateTime<Utc>,
) -> Result<Option<DateTime<Utc>>, Problem> {
    let next = schedule::instants(tx, s, after, Some(ends - Duration::milliseconds(1)), 1)
        .await?
        .instants
        .into_iter()
        .next();
    if let Some(i) = &next {
        sqlx::query(
            "INSERT INTO routine_occurrences (tenant_id, company_id, routine_id, routine_revision, due_at)
             VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4, $5)",
        )
        .bind(tenant)
        .bind(company)
        .bind(routine)
        .bind(revision)
        .bind(i.at)
        .execute(&mut **tx)
        .await?;
    }
    Ok(next.map(|i| i.at))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sponsor_an_owner_or_an_admin_manages_an_approved_schedule() {
        assert!(may_manage("member", "u1", Some("u1")));
        assert!(!may_manage("member", "u2", Some("u1")));
        assert!(may_manage("admin", "u2", Some("u1")));
        assert!(!may_manage("auditor", "u1", Some("u1")));
        assert!(!may_manage("member", "u1", None));
    }

    #[test]
    fn the_viewer_sees_only_what_the_authority_allows() {
        let v = viewer("member", "u1", Some("u1"), "enabled", false);
        assert_eq!(
            (v["canPause"].clone(), v["canResume"].clone()),
            (json!(true), json!(false))
        );
        let v = viewer("member", "u1", Some("u1"), "paused", true);
        assert_eq!(
            (v["canResume"].clone(), v["canCancel"].clone()),
            (json!(false), json!(true))
        );
        let v = viewer("auditor", "u1", None, "draft", false);
        assert_eq!(
            (v["canApprove"].clone(), v["canCancel"].clone()),
            (json!(false), json!(false))
        );
        let v = viewer("member", "u2", None, "draft", false);
        assert_eq!(v["canApprove"], json!(true));
        let v = viewer("owner", "u2", Some("u1"), "ended", false);
        assert!(v.as_object().unwrap().values().all(|x| x == &json!(false)));
    }
}
