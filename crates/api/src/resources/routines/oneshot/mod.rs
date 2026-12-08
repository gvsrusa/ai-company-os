//! ADR-0231 (Cowork 19a): authorize one scheduled occurrence and inspect its disposition.
//!
//! - `POST /v1/companies/{company_id}/routines/preview`: the exact instruction, sponsor,
//!   project/objective, employee, route/location, supported reasoning, fresh context, the local
//!   time with its IANA zone and the resolved UTC instant (a DST fold must be chosen; a time in
//!   a DST gap is refused), expiry and spend bounds, digested into a basis. Nothing is written.
//! - `POST /v1/companies/{company_id}/routines`: approve the previewed terms (same basis, else
//!   412). A positive spend bound needs an owner. Creates the routine and its one occurrence.
//! - `GET /v1/companies/{company_id}/routines`, `GET /v1/routines/{routine_id}`: list and record
//!   with the occurrence, its task/run/admission links, its disposition and history.
//! - `POST /v1/routines/{routine_id}/cancel` (If-Match): the sponsor, an owner or an admin stops
//!   an enabled routine before its occurrence fires.
//! - `fire::pass`: leases due occurrences and decides each once under current authority.
pub(in crate::resources::routines) mod fire;
mod read;
pub(in crate::resources::routines) mod terms;
mod write;
pub(crate) use fire::pass;

use super::super::{Tx, scope, uuid_param};
use crate::{App, http::Problem};
use axum::{
    Router,
    http::StatusCode,
    routing::{get, post},
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/routines/preview",
            post(write::preview),
        )
        .route(
            "/v1/companies/{company_id}/routines",
            get(read::list).post(write::confirm),
        )
        .route("/v1/routines/{routine_id}", get(read::detail))
        .route("/v1/routines/{routine_id}/cancel", post(write::cancel))
}

/// Pilot ceiling (DECISIONS §2): at most $1 per occurrence (owner approval).
pub(crate) const MAX_SPEND_MICROS: i64 = 1_000_000;
/// The furthest ahead a one-shot may be scheduled.
const MAX_LEAD_DAYS: i64 = 366;
/// The longest an approval may outlive its scheduled time (the catch-up window).
const MAX_WINDOW_DAYS: i64 = 7;
/// How late an occurrence may fire before it counts as missed (skipped, or the approved catch-up).
pub(crate) const GRACE_MINUTES: i64 = 10;
/// Most routines one list returns (newest first).
const LIST_MAX: i64 = 200;

pub(in crate::resources::routines) fn refused(
    status: StatusCode,
    code: &'static str,
    detail: &str,
) -> Problem {
    Problem::Refused(status, code, detail.to_owned())
}

/// ISO-8601 UTC text of a timestamp column, as a static SQL fragment.
macro_rules! iso {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}

/// One row per routine of the company (or the one routine), with its occurrence and the
/// occurrence's run and admission request. Every table is read under the caller's RLS.
const ROUTINES: &str = concat!(
    "SELECT r.id::text, r.company_id::text, r.project_id::text, r.agent_id::text, r.kind, r.revision,
       r.version, r.title, r.instruction, r.context_kind,
       to_char(r.local_time,'YYYY-MM-DD\"T\"HH24:MI') AS local_time, r.time_zone, r.utc_offset_seconds,
       r.fold, ",
    iso!("r.due_at"),
    " AS due_at, ",
    iso!("r.expires_at"),
    " AS expires_at, r.spend_limit_micros, r.missed_trigger, r.preview_basis,
       r.approved_preview::text AS approved_preview, r.sponsor_id::text, r.sponsor_role, r.state,
       r.cancelled_by::text, ",
    iso!("r.cancelled_at"),
    " AS cancelled_at, ",
    iso!("r.closed_at"),
    " AS closed_at, ",
    iso!("r.created_at"),
    " AS created_at, p.name AS project_name, a.name AS agent_name,
       o.id::text AS occurrence_id, ",
    iso!("o.due_at"),
    " AS occurrence_due_at, o.state AS occurrence_state, o.late, o.claim_count,
       o.task_id::text AS task_id, o.run_id::text AS run_id, o.reason_code, o.reason,
       o.decided_by::text AS decided_by, ",
    iso!("o.decided_at"),
    " AS decided_at, ar.state AS run_state, ar.outcome AS run_outcome,
       q.id::text AS admission_id, q.state AS admission_state, q.reason AS admission_reason,
       s.state AS spend_state, s.reserved_micros, s.settled_micros, s.outstanding_micros
  FROM routines r
  JOIN projects p ON p.tenant_id=r.tenant_id AND p.id=r.project_id
  JOIN agents a ON a.tenant_id=r.tenant_id AND a.id=r.agent_id
  LEFT JOIN routine_occurrences o ON o.tenant_id=r.tenant_id AND o.routine_id=r.id AND o.routine_revision=r.revision
  LEFT JOIN agent_runs ar ON ar.tenant_id=o.tenant_id AND ar.id=o.run_id
  LEFT JOIN admission_requests q ON q.tenant_id=o.tenant_id AND q.run_id=o.run_id
  LEFT JOIN admission_reservations s ON s.tenant_id=q.tenant_id AND s.request_id=q.id AND s.resource_kind='spend'
 WHERE r.company_id=$1::text::uuid AND r.kind='one_shot' AND ($2::text IS NULL OR r.id=$2::text::uuid)
 ORDER BY r.created_at DESC, r.id DESC LIMIT $3"
);

/// What the occurrence's latest state means to a reader: the routine's own decision, or once it
/// fired, where its run stands in admission and execution.
pub(in crate::resources::routines) fn disposition(
    occurrence: &str,
    run: Option<&str>,
    admission: Option<&str>,
    spend: Option<&str>,
) -> &'static str {
    match occurrence {
        "fired" => {
            if admission == Some("reconciliation_required")
                || spend == Some("reconciliation_required")
            {
                "reconciliation_required"
            } else {
                match run {
                    None | Some("queued") if admission == Some("held") => "held",
                    None | Some("queued") => "queued",
                    Some("running") => "running",
                    Some(_) => "settled",
                }
            }
        }
        "skipped" => "skipped",
        "denied" => "denied",
        "expired" => "expired",
        "cancelled" => "cancelled",
        _ => "scheduled",
    }
}

fn summary(r: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    let occurrence: Option<String> = r.try_get("occurrence_state")?;
    Ok(json!({
        "id": r.try_get::<String,_>("id")?,
        "companyId": r.try_get::<String,_>("company_id")?,
        "kind": r.try_get::<String,_>("kind")?,
        "title": r.try_get::<String,_>("title")?,
        "project": {"id": r.try_get::<String,_>("project_id")?, "name": r.try_get::<String,_>("project_name")?},
        "employee": {"id": r.try_get::<String,_>("agent_id")?, "name": r.try_get::<String,_>("agent_name")?},
        "schedule": {
            "localTime": r.try_get::<String,_>("local_time")?,
            "timeZone": r.try_get::<String,_>("time_zone")?,
            "utcOffsetSeconds": r.try_get::<i32,_>("utc_offset_seconds")?,
            "fold": r.try_get::<Option<String>,_>("fold")?,
            "dueAt": r.try_get::<String,_>("due_at")?,
        },
        "expiresAt": r.try_get::<String,_>("expires_at")?,
        "spendLimitMicros": r.try_get::<i64,_>("spend_limit_micros")?,
        "missedTrigger": r.try_get::<String,_>("missed_trigger")?,
        "sponsor": {"userId": r.try_get::<String,_>("sponsor_id")?, "role": r.try_get::<String,_>("sponsor_role")?},
        "authority": r.try_get::<String,_>("state")?,
        "disposition": disposition(
            occurrence.as_deref().unwrap_or("scheduled"),
            r.try_get::<Option<&str>,_>("run_state")?,
            r.try_get::<Option<&str>,_>("admission_state")?,
            r.try_get::<Option<&str>,_>("spend_state")?,
        ),
        "taskId": r.try_get::<Option<String>,_>("task_id")?,
        "runId": r.try_get::<Option<String>,_>("run_id")?,
        "version": r.try_get::<i32,_>("version")?,
        "createdAt": r.try_get::<String,_>("created_at")?,
    }))
}

async fn rows(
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

/// Who may cancel: the sponsor, or an owner or admin, while the routine is enabled.
pub(in crate::resources::routines) fn may_cancel(
    role: &str,
    user: &str,
    sponsor: &str,
    authority: &str,
) -> bool {
    authority == "enabled"
        && (matches!(role, "owner" | "admin") || (role == "member" && user == sponsor))
}

/// The routine record: terms, sponsor, authority, occurrence with links and history.
pub(super) async fn view(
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
    let approved: Value = serde_json::from_str(r.try_get::<&str, _>("approved_preview")?)
        .map_err(|_| Problem::Internal)?;
    let reserved =
        |k: &str| -> Result<Option<i64>, Problem> { Ok(r.try_get::<Option<i64>, _>(k)?) };
    let occurrence = match r.try_get::<Option<String>, _>("occurrence_id")? {
        None => Value::Null,
        Some(id) => {
            let admission = match r.try_get::<Option<String>, _>("admission_id")? {
                None => Value::Null,
                Some(q) => json!({
                    "requestId": q,
                    "state": r.try_get::<Option<String>,_>("admission_state")?,
                    "reason": r.try_get::<Option<String>,_>("admission_reason")?,
                    "reservedMicros": reserved("reserved_micros")?.unwrap_or(0),
                    "settledMicros": reserved("settled_micros")?.unwrap_or(0),
                    "outstandingMicros": reserved("outstanding_micros")?.unwrap_or(0),
                }),
            };
            let run = match r.try_get::<Option<String>, _>("run_state")? {
                None => Value::Null,
                Some(state) => {
                    json!({"state": state, "outcome": r.try_get::<Option<String>,_>("run_outcome")?})
                }
            };
            json!({
                "id": id,
                "dueAt": r.try_get::<Option<String>,_>("occurrence_due_at")?,
                "state": r.try_get::<Option<String>,_>("occurrence_state")?,
                "late": r.try_get::<Option<bool>,_>("late")?.unwrap_or(false),
                "attempts": r.try_get::<Option<i32>,_>("claim_count")?.unwrap_or(0),
                "reasonCode": r.try_get::<Option<String>,_>("reason_code")?,
                "reason": r.try_get::<Option<String>,_>("reason")?,
                "decidedBy": r.try_get::<Option<String>,_>("decided_by")?,
                "decidedAt": r.try_get::<Option<String>,_>("decided_at")?,
                "taskId": r.try_get::<Option<String>,_>("task_id")?,
                "runId": r.try_get::<Option<String>,_>("run_id")?,
                "run": run,
                "admission": admission,
                "disposition": dto["disposition"].clone(),
            })
        }
    };
    let history: Vec<Value> = sqlx::query(concat!(
        "SELECT id::text, kind, ",
        iso!("created_at"),
        " AS at, actor_type, actor_id::text, reason_code, reason, attempt
           FROM routine_occurrence_events WHERE routine_id=$1::text::uuid
          ORDER BY created_at, id LIMIT 100"
    ))
    .bind(routine)
    .fetch_all(&mut **tx)
    .await?
    .iter()
    .map(|e| {
        Ok(json!({
            "id": e.try_get::<String,_>("id")?,
            "kind": e.try_get::<String,_>("kind")?,
            "at": e.try_get::<String,_>("at")?,
            "actorType": e.try_get::<String,_>("actor_type")?,
            "actorId": e.try_get::<String,_>("actor_id")?,
            "reasonCode": e.try_get::<Option<String>,_>("reason_code")?,
            "reason": e.try_get::<Option<String>,_>("reason")?,
            "attempt": e.try_get::<i32,_>("attempt")?,
        }))
    })
    .collect::<Result<_, Problem>>()?;
    let sponsor: String = r.try_get("sponsor_id")?;
    let authority: String = r.try_get("state")?;
    let o = dto.as_object_mut().ok_or(Problem::Internal)?;
    o.insert("revision".into(), json!(r.try_get::<i32, _>("revision")?));
    o.insert(
        "instruction".into(),
        json!(r.try_get::<String, _>("instruction")?),
    );
    o.insert(
        "context".into(),
        json!({"kind": r.try_get::<String,_>("context_kind")?}),
    );
    o.insert(
        "previewBasis".into(),
        json!(r.try_get::<String, _>("preview_basis")?),
    );
    o.insert("approvedPreview".into(), approved);
    o.insert(
        "cancelledBy".into(),
        json!(r.try_get::<Option<String>, _>("cancelled_by")?),
    );
    o.insert(
        "cancelledAt".into(),
        json!(r.try_get::<Option<String>, _>("cancelled_at")?),
    );
    o.insert(
        "closedAt".into(),
        json!(r.try_get::<Option<String>, _>("closed_at")?),
    );
    o.insert("occurrence".into(), occurrence);
    o.insert("history".into(), json!(history));
    o.insert(
        "viewer".into(),
        json!({"canCancel": may_cancel(role, user, &sponsor, &authority)}),
    );
    Ok(dto)
}

/// The company must be one this tenant holds (404 otherwise, for every caller).
pub(in crate::resources::routines) async fn company(
    tx: &mut Tx,
    raw: &str,
) -> Result<String, Problem> {
    let company = uuid_param("companyId", raw)?;
    sqlx::query("SELECT 1 FROM companies WHERE id=$1::text::uuid")
        .bind(&company)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    Ok(company)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disposition_separates_authority_from_execution() {
        assert_eq!(disposition("scheduled", None, None, None), "scheduled");
        assert_eq!(
            disposition("fired", Some("queued"), Some("queued"), None),
            "queued"
        );
        assert_eq!(
            disposition("fired", Some("queued"), Some("held"), None),
            "held"
        );
        assert_eq!(
            disposition("fired", Some("running"), Some("admitted"), Some("admitted")),
            "running"
        );
        assert_eq!(
            disposition("fired", Some("succeeded"), Some("settled"), Some("settled")),
            "settled"
        );
        assert_eq!(
            disposition("fired", Some("failed"), Some("settled"), None),
            "settled"
        );
        assert_eq!(
            disposition(
                "fired",
                Some("succeeded"),
                Some("settled"),
                Some("reconciliation_required")
            ),
            "reconciliation_required"
        );
        assert_eq!(
            disposition(
                "fired",
                Some("running"),
                Some("reconciliation_required"),
                None
            ),
            "reconciliation_required"
        );
        for s in ["skipped", "denied", "expired", "cancelled"] {
            assert_eq!(disposition(s, None, None, None), s);
        }
    }

    #[test]
    fn only_the_sponsor_or_an_owner_or_admin_cancels_an_enabled_routine() {
        assert!(may_cancel("member", "u1", "u1", "enabled"));
        assert!(!may_cancel("member", "u2", "u1", "enabled"));
        assert!(may_cancel("admin", "u2", "u1", "enabled"));
        assert!(may_cancel("owner", "u2", "u1", "enabled"));
        assert!(!may_cancel("auditor", "u1", "u1", "enabled"));
        assert!(!may_cancel("owner", "u1", "u1", "consumed"));
    }
}
