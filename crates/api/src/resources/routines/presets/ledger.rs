//! Reading the routines of one conversation and one routine's occurrence ledger.
//!
//! Any active member who may read the company reads a routine's ledger (as 19b's record); the
//! conversation's list is read only by someone who can read that conversation.
use super::super::recurrence::{company_of, may_manage, rows, summary};
use super::{Problem, RequestId, Tx, iso_sql, scope, session, uuid_param};
use crate::{
    App,
    http::Entity,
    resources::{input, query},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

/// Routines one conversation lists (newest first), and occurrences per ledger page.
const CONVERSATION_MAX: i64 = 50;
const PAGE_DEFAULT: i64 = 25;
const PAGE_MAX: i64 = 50;

/// Spend counted against a routine's cumulative cap: admitted, outstanding and settled (19b).
pub(super) const SPENT: &str = r#"SELECT coalesce(sum(CASE
      WHEN s.state = 'admitted' THEN greatest(s.reserved_micros, s.settled_micros + s.outstanding_micros)
      WHEN s.state = 'reconciliation_required' THEN s.settled_micros + s.outstanding_micros
      ELSE s.settled_micros END), 0)::bigint
     FROM routine_occurrences o
     JOIN admission_requests q ON q.tenant_id=o.tenant_id AND q.run_id=o.run_id
     JOIN admission_reservations s ON s.tenant_id=q.tenant_id AND s.request_id=q.id AND s.resource_kind='spend'
    WHERE o.routine_id=$1::text::uuid"#;

/// How an occurrence came to exist: a manual request, a late (catch-up) firing, or its schedule.
pub(super) fn origin(stored: &str, late: bool) -> &'static str {
    match (stored, late) {
        ("manual", _) => "manual",
        (_, true) => "catch_up",
        _ => "scheduled",
    }
}

/// Who may run a routine now (the API enforces the same rules).
pub(super) fn can_run_now(
    role: &str,
    user: &str,
    sponsor: Option<&str>,
    authority: &str,
    expired: bool,
    paid: bool,
) -> bool {
    authority == "enabled"
        && !expired
        && may_manage(role, user, sponsor)
        && (!paid || role == "owner")
}

const OCCURRENCES: &str = concat!(
    "SELECT o.id::text, o.routine_revision, o.due_at, o.state, o.late, o.origin, o.claim_count,
            o.reason_code, o.reason, o.task_id::text AS task_id, o.run_id::text AS run_id,
            o.context_session_id::text AS context_session_id, o.context_session_revision,
            o.requested_by::text AS requested_by, ",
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
      WHERE o.routine_id=$1::text::uuid AND ($2::text IS NULL OR o.id=$2::text::uuid)
        AND ($3::timestamptz IS NULL OR (o.due_at, o.id) < ($3, $4::text::uuid))
      ORDER BY o.due_at DESC, o.id DESC LIMIT $5"
);

/// One ledger entry as the API shows it.
fn occurrence_json(o: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    use super::super::oneshot::{disposition, terms::iso};
    let state: String = o.try_get("state")?;
    let late: bool = o.try_get("late")?;
    let admission = match o.try_get::<Option<String>, _>("admission_id")? {
        None => Value::Null,
        Some(id) => {
            json!({"requestId": id, "state": o.try_get::<Option<String>,_>("admission_state")?,
            "reason": o.try_get::<Option<String>,_>("admission_reason")?,
            "reservedMicros": o.try_get::<Option<i64>,_>("reserved_micros")?.unwrap_or(0),
            "settledMicros": o.try_get::<Option<i64>,_>("settled_micros")?.unwrap_or(0),
            "outstandingMicros": o.try_get::<Option<i64>,_>("outstanding_micros")?.unwrap_or(0)})
        }
    };
    let run = match o.try_get::<Option<String>, _>("run_state")? {
        None => Value::Null,
        Some(s) => json!({"state": s, "outcome": o.try_get::<Option<String>,_>("run_outcome")?}),
    };
    let context = match o.try_get::<Option<String>, _>("context_session_id")? {
        None => Value::Null,
        Some(s) => {
            json!({"sessionId": s, "revision": o.try_get::<Option<i32>,_>("context_session_revision")?})
        }
    };
    Ok(json!({
        "id": o.try_get::<String,_>("id")?,
        "revision": o.try_get::<i32,_>("routine_revision")?,
        "origin": origin(o.try_get::<&str,_>("origin")?, late),
        "dueAt": iso(o.try_get("due_at")?),
        "localTime": o.try_get::<chrono::NaiveDateTime,_>("local_due")?.format("%Y-%m-%dT%H:%M").to_string(),
        "state": state,
        "disposition": disposition(&state, o.try_get("run_state")?, o.try_get("admission_state")?, o.try_get("spend_state")?),
        "late": late,
        "attempts": o.try_get::<i32,_>("claim_count")?,
        "reasonCode": o.try_get::<Option<String>,_>("reason_code")?,
        "reason": o.try_get::<Option<String>,_>("reason")?,
        "requestedBy": o.try_get::<Option<String>,_>("requested_by")?,
        "decidedAt": o.try_get::<Option<String>,_>("decided_at")?,
        "taskId": o.try_get::<Option<String>,_>("task_id")?,
        "runId": o.try_get::<Option<String>,_>("run_id")?,
        "context": context,
        "run": run,
        "admission": admission,
    }))
}

/// One occurrence of `routine` by id.
pub(super) async fn one(tx: &mut Tx, routine: &str, occurrence: &str) -> Result<Value, Problem> {
    let row = sqlx::query(OCCURRENCES)
        .bind(routine)
        .bind(occurrence)
        .bind(None::<chrono::DateTime<chrono::Utc>>)
        .bind(None::<String>)
        .bind(1_i64)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Internal)?;
    occurrence_json(&row)
}

/// The waiting scheduled occurrence (the next trigger), if any.
pub(super) async fn next(tx: &mut Tx, routine: &str) -> Result<Value, Problem> {
    use super::super::oneshot::terms::iso;
    let n: Option<(String, chrono::DateTime<chrono::Utc>, i32)> = sqlx::query_as(
        "SELECT id::text, due_at, routine_revision FROM routine_occurrences
          WHERE routine_id=$1::text::uuid AND state='scheduled'",
    )
    .bind(routine)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(n.map_or(
        Value::Null,
        |(id, due, revision)| json!({"id": id, "dueAt": iso(due), "revision": revision}),
    ))
}

/// `GET /v1/recurring-routines/{routine_id}/occurrences?before=&limit=`: newest first.
pub(super) async fn occurrences(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(raw): Path<String>,
    RawQuery(q): RawQuery,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let routine = uuid_param("routineId", &raw)?;
        let fields = query::fields(q.as_deref().unwrap_or(""));
        let mut errors = vec![];
        input::check_keys(&fields, &["before", "limit"], &mut errors);
        let limit = match fields.get("limit") {
            None => PAGE_DEFAULT,
            Some(v) => match v.as_str().and_then(|s| s.parse::<i64>().ok()) {
                Some(n) if (1..=PAGE_MAX).contains(&n) => n,
                _ => {
                    errors.push(issue("limit", &format!("Expected 1 to {PAGE_MAX}")));
                    PAGE_DEFAULT
                }
            },
        };
        let before = match fields.get("before") {
            None => None,
            Some(v) => match v.as_str().and_then(crate::http::parsed_uuid) {
                Some(u) => Some(u.to_string()),
                None => {
                    errors.push(issue("before", "must be a UUID"));
                    None
                }
            },
        };
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        let company = company_of(&mut ctx.tx, &routine).await?;
        // The cursor is an occurrence of this routine; anything else starts over.
        let at: Option<chrono::DateTime<chrono::Utc>> = match &before {
            None => None,
            Some(b) => Some(
                sqlx::query_scalar(
                    "SELECT due_at FROM routine_occurrences WHERE id=$1::text::uuid AND routine_id=$2::text::uuid",
                )
                .bind(b)
                .bind(&routine)
                .fetch_optional(&mut *ctx.tx)
                .await?
                .ok_or(Problem::ListCursor)?,
            ),
        };
        let rows = sqlx::query(OCCURRENCES)
            .bind(&routine)
            .bind(None::<String>)
            .bind(at)
            .bind(&before)
            .bind(limit + 1)
            .fetch_all(&mut *ctx.tx)
            .await?;
        let more = rows.len() as i64 > limit;
        let items = rows
            .iter()
            .take(limit as usize)
            .map(occurrence_json)
            .collect::<Result<Vec<_>, Problem>>()?;
        let older = if more {
            items.last().map(|o| o["id"].clone()).unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        let authority: String = sqlx::query_scalar("SELECT state FROM routines WHERE id=$1::text::uuid")
            .bind(&routine)
            .fetch_one(&mut *ctx.tx)
            .await?;
        let next = next(&mut ctx.tx, &routine).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({"routineId": routine, "companyId": company, "authority": authority,
                          "next": next, "items": items, "olderCursor": older}))
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// `GET /v1/cowork-sessions/{session_id}/routines`: every routine of the conversation.
pub(super) async fn conversation(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let s = session(&mut ctx.tx, &raw).await?;
        let found = sqlx::query(
            "SELECT r.id::text, r.source_kind, r.preset_id, r.preset_revision,
                    r.preset_params::text AS preset_params, r.source_messages::text AS source_messages,
                    r.source_digest, v.ends_at <= clock_timestamp() AS expired,
                    v.occurrence_cap_micros, v.cumulative_cap_micros, v.sponsor_id::text AS sponsor
               FROM routines r
               JOIN routine_revisions v ON v.tenant_id=r.tenant_id AND v.routine_id=r.id
                    AND v.revision=r.revision
              WHERE r.session_id=$1::text::uuid AND r.kind='recurring'
              ORDER BY r.created_at DESC, r.id DESC LIMIT $2",
        )
        .bind(&s.id)
        .bind(CONVERSATION_MAX)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let mut items = vec![];
        for f in &found {
            let rid: String = f.try_get("id")?;
            let Some(r) = rows(&mut ctx.tx, &s.company, Some(&rid), 1).await?.pop() else {
                continue;
            };
            let dto = summary(&r)?;
            let spent: i64 = sqlx::query_scalar(SPENT)
                .bind(&rid)
                .fetch_one(&mut *ctx.tx)
                .await?;
            let occurrence_cap: i64 = f.try_get("occurrence_cap_micros")?;
            let cumulative_cap: i64 = f.try_get("cumulative_cap_micros")?;
            let expired: bool = f.try_get("expired")?;
            let sponsor: Option<String> = f.try_get("sponsor")?;
            let parse = |k: &str| -> Result<Value, Problem> {
                Ok(match f.try_get::<Option<String>, _>(k)? {
                    None => Value::Null,
                    Some(t) => serde_json::from_str(&t).map_err(|_| Problem::Internal)?,
                })
            };
            let messages = parse("source_messages")?;
            let source = match f.try_get::<Option<String>, _>("source_kind")? {
                None => Value::Null,
                Some(kind) => json!({
                    "kind": kind,
                    "preset": {"id": f.try_get::<Option<String>,_>("preset_id")?,
                               "revision": f.try_get::<Option<i32>,_>("preset_revision")?,
                               "params": parse("preset_params")?},
                    "messages": messages,
                    "digest": f.try_get::<Option<String>,_>("source_digest")?,
                }),
            };
            let authority = dto["authority"].as_str().unwrap_or("").to_owned();
            items.push(json!({
                "routine": dto,
                "source": source,
                "expired": expired,
                "spentMicros": spent,
                "remainingMicros": (cumulative_cap - spent).max(0),
                "occurrenceCapMicros": occurrence_cap,
                "canRunNow": can_run_now(&ctx.role, &ctx.user, sponsor.as_deref(), &authority,
                                         expired, occurrence_cap > 0 || cumulative_cap > 0),
                "canManage": may_manage(&ctx.role, &ctx.user, sponsor.as_deref()),
            }));
        }
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({"session": {"id": s.id, "title": s.title, "companyId": s.company,
                                      "projectId": s.project},
                          "items": items}))
            .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_distinguishes_manual_catch_up_and_scheduled() {
        assert_eq!(origin("manual", false), "manual");
        assert_eq!(origin("scheduled", true), "catch_up");
        assert_eq!(origin("scheduled", false), "scheduled");
    }

    #[test]
    fn only_a_manager_runs_an_enabled_unexpired_routine_and_paid_needs_an_owner() {
        assert!(can_run_now(
            "member",
            "u1",
            Some("u1"),
            "enabled",
            false,
            false
        ));
        assert!(!can_run_now(
            "member",
            "u2",
            Some("u1"),
            "enabled",
            false,
            false
        ));
        assert!(can_run_now(
            "admin",
            "u2",
            Some("u1"),
            "enabled",
            false,
            false
        ));
        assert!(!can_run_now(
            "admin",
            "u2",
            Some("u1"),
            "enabled",
            false,
            true
        ));
        assert!(can_run_now(
            "owner",
            "u2",
            Some("u1"),
            "enabled",
            false,
            true
        ));
        assert!(!can_run_now(
            "owner",
            "u1",
            Some("u1"),
            "paused",
            false,
            false
        ));
        assert!(!can_run_now(
            "owner",
            "u1",
            Some("u1"),
            "enabled",
            true,
            false
        ));
        assert!(!can_run_now(
            "auditor",
            "u1",
            Some("u1"),
            "enabled",
            false,
            false
        ));
    }
}
