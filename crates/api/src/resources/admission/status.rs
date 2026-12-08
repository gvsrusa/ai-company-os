//! Cowork 15b (ADR-0221): one authorized admission request, read-only.
//!
//! - `GET /v1/companies/{company_id}/admission-requests/{request_id}`: the request of this company,
//!   whatever its state (the limits view lists at most 50 waiting or unresolved ones; admitted and
//!   settled requests resolve here after they leave that list).
//! - `GET /v1/agent-runs/{run_id}/admission`: the same projection keyed by the visible run, or
//!   `request: null` for a run with no admission record (started before ADR-0221).
//!
//! Both need company and run read authority. The request is joined through its actual company,
//! project, task and run, so a request outside the path's company, another tenant's request and a
//! missing one are the same 404. Reads are plain SELECTs under tenant RLS: they never claim,
//! settle, release or wake a request, and they return nothing about other tenants or the shared
//! queue (no rank, foreign counts or estimates).
use super::super::{Tx, scope, uuid_param};
use super::limits::{disposition, reason};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
};
use axum::{
    Router,
    extract::{Extension, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Map, Value, json};
use sqlx::{Row, postgres::PgRow};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/admission-requests/{request_id}",
            get(by_request),
        )
        .route("/v1/agent-runs/{run_id}/admission", get(by_run))
}

macro_rules! ts {
    ($col:literal) => {
        concat!(
            "to_char(",
            $col,
            r#" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#
        )
    };
}

/// The scoped projection: one request joined through its company, project, task and run, its
/// slot and spend reservations, the run's first `RUN_STARTED` event and the company's current
/// limits. `$1` is the tenant; the caller appends the key predicate.
macro_rules! projection {
    () => { concat!(
    "SELECT q.id::text AS id, q.run_id::text AS run_id, q.task_id::text AS task_id,
            q.company_id::text AS company_id, q.project_id::text AS project_id, t.title,
            q.state, q.reason, q.bound, q.attended, ",
    ts!("q.received_at"),
    " AS received_at, ",
    ts!("q.queued_at"),
    " AS queued_at, ",
    ts!("q.deadline_at"),
    " AS deadline_at, ",
    ts!("q.admitted_at"),
    " AS admitted_at, ",
    ts!("q.checked_at"),
    " AS checked_at, ",
    ts!("q.ended_at"),
    " AS ended_at,
            sp.reserved_micros, sp.settled_micros, sp.outstanding_micros, sp.state AS spend_state, ",
    ts!("sp.settled_at"),
    " AS spend_settled_at, sl.state AS slot_state, ",
    ts!("sl.settled_at"),
    " AS slot_settled_at,
            (SELECT ",
    ts!("min(e.created_at)"),
    " FROM run_events e
              WHERE e.tenant_id = q.tenant_id AND e.run_id = q.run_id AND e.type = 'RUN_STARTED') AS run_started_at,
            l.version AS limits_version, l.per_occurrence_micros AS limits_per,
            l.expires_at > clock_timestamp() AS limits_current
       FROM admission_requests q
       JOIN projects p ON p.tenant_id = q.tenant_id AND p.company_id = q.company_id AND p.id = q.project_id
       JOIN tasks t ON t.tenant_id = q.tenant_id AND t.company_id = q.company_id
                   AND t.project_id = q.project_id AND t.id = q.task_id
       JOIN agent_runs r ON r.tenant_id = q.tenant_id AND r.company_id = q.company_id
                        AND r.task_id = q.task_id AND r.id = q.run_id
       LEFT JOIN admission_reservations sp ON sp.tenant_id = q.tenant_id AND sp.request_id = q.id
                                          AND sp.resource_kind = 'spend'
       LEFT JOIN admission_reservations sl ON sl.tenant_id = q.tenant_id AND sl.request_id = q.id
                                          AND sl.resource_kind = 'slot'
       LEFT JOIN company_admission_limits l ON l.tenant_id = q.tenant_id AND l.company_id = q.company_id
      WHERE q.tenant_id = $1::text::uuid"
    ) };
}
#[cfg(test)]
const PROJECTION: &str = projection!();

/// Contract names for a reservation's state.
fn reservation_state(stored: &str) -> &'static str {
    match stored {
        "admitted" => "admitted",
        "settled" => "settled",
        _ => "reconciliationRequired",
    }
}

/// The company's limits as they stand now, labelled current: no source records the version a
/// past decision used, so none is claimed. Only unattended work is governed by them.
fn current_limits(
    attended: bool,
    version: Option<i32>,
    per: Option<i64>,
    current: Option<bool>,
) -> Value {
    match (attended, version, per, current) {
        (false, Some(version), Some(per), Some(current)) => json!({
            "version": version,
            "status": if !current { "expired" } else if per == 0 { "revoked" } else { "active" },
            "basis": "current",
        }),
        _ => Value::Null,
    }
}

fn line(state: Option<&str>, settled_at: Option<&str>) -> Value {
    match state {
        Some(s) => json!({"state": reservation_state(s), "settledAt": settled_at}),
        None => Value::Null,
    }
}

fn item(r: &PgRow) -> Result<Value, Problem> {
    let attended: bool = r.try_get("attended")?;
    let mut o = Map::new();
    let mut put = |k: &str, v: Value| {
        o.insert(k.to_owned(), v);
    };
    put("requestId", json!(r.try_get::<&str, _>("id")?));
    put("runId", json!(r.try_get::<&str, _>("run_id")?));
    put("taskId", json!(r.try_get::<&str, _>("task_id")?));
    put("taskTitle", json!(r.try_get::<&str, _>("title")?));
    put("companyId", json!(r.try_get::<&str, _>("company_id")?));
    put("projectId", json!(r.try_get::<&str, _>("project_id")?));
    put("disposition", json!(disposition(r.try_get("state")?)));
    put(
        "reason",
        json!(r.try_get::<Option<&str>, _>("reason")?.map(reason)),
    );
    put("bound", json!(r.try_get::<Option<&str>, _>("bound")?));
    put("attended", json!(attended));
    for (k, c) in [
        ("receivedAt", "received_at"),
        ("queuedAt", "queued_at"),
        ("deadlineAt", "deadline_at"),
        ("checkedAt", "checked_at"),
    ] {
        put(k, json!(r.try_get::<&str, _>(c)?));
    }
    for (k, c) in [
        ("admittedAt", "admitted_at"),
        ("endedAt", "ended_at"),
        ("runStartedAt", "run_started_at"),
    ] {
        put(k, json!(r.try_get::<Option<&str>, _>(c)?));
    }
    for (k, c) in [
        ("reservedMicros", "reserved_micros"),
        ("settledMicros", "settled_micros"),
        ("outstandingMicros", "outstanding_micros"),
    ] {
        put(k, json!(r.try_get::<Option<i64>, _>(c)?));
    }
    put(
        "slot",
        line(r.try_get("slot_state")?, r.try_get("slot_settled_at")?),
    );
    put(
        "spend",
        line(r.try_get("spend_state")?, r.try_get("spend_settled_at")?),
    );
    put(
        "limits",
        current_limits(
            attended,
            r.try_get("limits_version")?,
            r.try_get("limits_per")?,
            r.try_get("limits_current")?,
        ),
    );
    Ok(Value::Object(o))
}

async fn by_request(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, request)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        if !aicos_authz::can(&ctx.role, "run.read") {
            return Err(Problem::Forbidden);
        }
        let company = uuid_param("companyId", &company)?;
        let request = uuid_param("requestId", &request)?;
        let row = sqlx::query(concat!(
            projection!(),
            " AND q.company_id = $2::text::uuid AND q.id = $3::text::uuid"
        ))
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&request)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        let body = item(&row)?;
        ctx.tx.commit().await?;
        Ok(Entity(body).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

async fn by_run(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        if !aicos_authz::can(&ctx.role, "company.read") {
            return Err(Problem::Forbidden);
        }
        let run = uuid_param("runId", &run)?;
        sqlx::query(
            "SELECT 1 FROM agent_runs WHERE tenant_id = $1::text::uuid AND id = $2::text::uuid",
        )
        .bind(&ctx.tenant)
        .bind(&run)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
        let row = sqlx::query(concat!(projection!(), " AND q.run_id = $2::text::uuid"))
            .bind(&ctx.tenant)
            .bind(&run)
            .fetch_optional(&mut *ctx.tx)
            .await?;
        let request = row.as_ref().map(item).transpose()?;
        ctx.tx.commit().await?;
        Ok(Entity(json!({"runId": run, "request": request})).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

/// For the Team board (slice 16): each listed run's admission disposition, keyed by run id.
/// Runs without an admission record are absent (the board shows nothing for them). Same tenant
/// scope and read-only guarantee as the endpoints above; the integrator mounts it in the board
/// read once (`RunAdmissionDispositions`).
#[allow(dead_code)]
pub(crate) async fn dispositions(
    tx: &mut Tx,
    tenant: &str,
    runs: &[String],
) -> Result<Value, Problem> {
    let rows = sqlx::query(
        "SELECT q.run_id::text AS run_id, q.state, q.reason FROM admission_requests q
          WHERE q.tenant_id = $1::text::uuid AND q.run_id = ANY($2::text[]::uuid[])",
    )
    .bind(tenant)
    .bind(runs)
    .fetch_all(&mut **tx)
    .await?;
    let mut out = Map::new();
    for r in &rows {
        out.insert(
            r.try_get::<String, _>("run_id")?,
            json!({
                "disposition": disposition(r.try_get("state")?),
                "reason": r.try_get::<Option<&str>, _>("reason")?.map(reason),
            }),
        );
    }
    Ok(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reservation_states_use_contract_names() {
        assert_eq!(reservation_state("admitted"), "admitted");
        assert_eq!(reservation_state("settled"), "settled");
        assert_eq!(
            reservation_state("reconciliation_required"),
            "reconciliationRequired"
        );
        assert_eq!(line(None, None), Value::Null);
        assert_eq!(
            line(Some("settled"), Some("2026-12-07T00:00:00.000Z")),
            json!({"state":"settled","settledAt":"2026-12-07T00:00:00.000Z"})
        );
    }

    #[test]
    fn limits_are_labelled_current_and_only_for_unattended_work() {
        assert_eq!(
            current_limits(true, Some(2), Some(1), Some(true)),
            Value::Null
        );
        assert_eq!(current_limits(false, None, None, None), Value::Null);
        assert_eq!(
            current_limits(false, Some(2), Some(500), Some(true)),
            json!({"version":2,"status":"active","basis":"current"})
        );
        assert_eq!(
            current_limits(false, Some(3), Some(0), Some(true))["status"],
            "revoked"
        );
        assert_eq!(
            current_limits(false, Some(3), Some(500), Some(false))["status"],
            "expired"
        );
    }

    #[test]
    fn the_projection_reads_only() {
        let sql = PROJECTION.to_ascii_uppercase();
        for verb in ["UPDATE ", "INSERT ", "DELETE ", "FOR UPDATE", "AUTH."] {
            assert!(!sql.contains(verb), "{verb}");
        }
        assert!(PROJECTION.contains("q.tenant_id = $1::text::uuid"));
    }
}
