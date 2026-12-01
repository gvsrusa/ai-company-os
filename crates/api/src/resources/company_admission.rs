//! Pause and resume admission of new task runs for one company (ADR-0194).
use super::{Tx, change::Change, input, scope, task_coordinator, uuid_param, write};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::issue,
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{Method, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/admission",
            get(handle).put(handle),
        )
        .route("/v1/tenants/{tenant_id}/stop-report", get(stop_report))
}

/// ADR-0202: what is stopped, what is still running or expiring, and what is unresolved, per
/// company of the tenant and for the fleet. Reads only; nothing is changed.
async fn stop_report(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tenant): Path<String>,
    headers: axum::http::HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, Some(&tenant), "run.read").await?;
        let fleet: (bool, Option<String>) = sqlx::query_as(
            r#"SELECT stopped, to_char(since AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM platform_stop_state()"#,
        )
        .fetch_one(&mut *ctx.tx)
        .await?;
        let rows = sqlx::query(r#"SELECT c.id::text, c.name,
                coalesce(d.paused, false) AS paused,
                to_char(d.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS decided_at,
                (SELECT count(*) FROM agent_runs r WHERE r.company_id=c.id AND r.state IN ('queued','running')) AS in_flight,
                (SELECT count(*) FROM pool_jobs j WHERE j.company_id=c.id AND j.status='leased') AS leased,
                (SELECT min(j.lease_expires_at) FROM pool_jobs j WHERE j.company_id=c.id AND j.status='leased') AS next_lease_expiry,
                (SELECT count(*) FROM run_outcome_checks o JOIN agent_runs r ON r.id=o.run_id WHERE r.company_id=c.id AND o.state='unknown') AS unknown_outcomes,
                (SELECT count(*) FROM agent_runs r WHERE r.company_id=c.id AND r.state='failed'
                   AND r.ended_at >= coalesce(d.created_at, now()) AND r.failure_reason ~ '(company_paused|fleet_stopped|mandate_inactive|knowledge_quarantined)') AS stopped_at_next_effect,
                (SELECT count(*) FROM run_mandates m WHERE m.company_id=c.id AND m.status='revoked') AS revoked_mandates
              FROM companies c
              LEFT JOIN LATERAL (SELECT paused, created_at FROM company_admission_decisions x WHERE x.company_id=c.id ORDER BY generation DESC LIMIT 1) d ON true
             ORDER BY c.name, c.id LIMIT 200"#)
            .fetch_all(&mut *ctx.tx).await?;
        let companies = rows.iter().map(|r| Ok(json!({
            "companyId": r.try_get::<&str,_>("id")?, "name": r.try_get::<&str,_>("name")?,
            "paused": r.try_get::<bool,_>("paused")?, "decidedAt": r.try_get::<Option<&str>,_>("decided_at")?,
            "inFlightRuns": r.try_get::<i64,_>("in_flight")?, "leasedPrivateJobs": r.try_get::<i64,_>("leased")?,
            "nextLeaseExpiry": r.try_get::<Option<chrono::DateTime<chrono::Utc>>,_>("next_lease_expiry")?
                .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
            "unknownOutcomes": r.try_get::<i64,_>("unknown_outcomes")?,
            "stoppedAtNextEffect": r.try_get::<i64,_>("stopped_at_next_effect")?,
            "revokedMandates": r.try_get::<i64,_>("revoked_mandates")?,
        }))).collect::<Result<Vec<_>, Problem>>()?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"fleet":{"stopped":fleet.0,"since":if fleet.0 {fleet.1} else {None}},"companies":companies})).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

/// What a pause refuses, and what it leaves running. Shown verbatim beside the control.
const COVERED: [&str; 6] = [
    "Starting a task run from a task page or the API",
    "Launching a plan's ready tasks",
    "Runs authorized in advance that would start when their dependencies clear (they fail and need authorizing again after a resume)",
    "Running work at its next model call, tool call or publication (the run ends as failed)",
    "New plan drafts and baseline test checks",
    "Executing approved actions an AI employee asked for",
];
const NOT_COVERED: [&str; 4] = [
    "A model call or provider action already sent before the pause finishes and keeps its record",
    "A plan draft already being written and a baseline check already queued",
    "Approved actions a person asked for",
    "Reading, alerts and reconciliation",
];

/// Called by every task-run admission before it inserts a run. Locks the company row FOR SHARE
/// (the decision guard takes FOR NO KEY UPDATE), then reads the latest decision in a later
/// statement, so a start either commits before a pause or waits for it and is refused.
pub(in crate::resources) async fn require_open(tx: &mut Tx, company: &str) -> Result<(), Problem> {
    // ADR-0202: the operator's fleet stop comes first; the shared lock serializes with it.
    let (fleet,): (bool,) = sqlx::query_as(
        "SELECT (SELECT stopped FROM platform_stop_state()) FROM (SELECT pg_advisory_xact_lock_shared(hashtextextended('aicos-fleet-stop',0))) l",
    )
    .fetch_one(&mut **tx)
    .await?;
    if fleet {
        return Err(Problem::CodedConflict(
            "fleet_stopped",
            "The platform operator stopped all agent work on this deployment. Nothing started; work resumes only when the operator lifts the stop.".into(),
            None,
        ));
    }
    sqlx::query("SELECT 1 FROM companies WHERE id=$1::text::uuid FOR SHARE")
        .bind(company)
        .fetch_one(&mut **tx)
        .await?;
    let latest: Option<(bool, String)> = sqlx::query_as(
        "SELECT paused, reason FROM company_admission_decisions WHERE company_id=$1::text::uuid ORDER BY generation DESC LIMIT 1",
    )
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?;
    match latest {
        Some((true, reason)) => Err(Problem::CodedConflict(
            "company_paused",
            format!(
                "New task runs are paused for this company ({reason}). Nothing started. An owner or admin can resume admission from Operations."
            ),
            None,
        )),
        _ => Ok(()),
    }
}

fn decision(req: &Request) -> Result<(bool, String), Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let paused = obj.get("paused").and_then(Value::as_bool);
    if paused.is_none() {
        errors.push(issue("paused", "Expected boolean"));
    }
    let reason = obj.get("reason").and_then(Value::as_str).map(str::trim);
    match reason {
        Some(r) if (1..=500).contains(&r.chars().count()) => {}
        _ => errors.push(issue("reason", "Give a reason of 1 to 500 characters")),
    }
    input::check_keys(obj, &["paused", "reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok((
        paused.ok_or(Problem::Internal)?,
        reason.ok_or(Problem::Internal)?.to_owned(),
    ))
}

async fn view(tx: &mut Tx, company: &str, reader: &str, role: &str) -> Result<Value, Problem> {
    let members = task_coordinator::members(tx).await?;
    let rows = sqlx::query(r#"SELECT generation, paused, reason, decided_by::text,
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS decided_at
        FROM company_admission_decisions WHERE company_id=$1::text::uuid ORDER BY generation DESC LIMIT 20"#)
        .bind(company).fetch_all(&mut **tx).await?;
    let history = rows
        .iter()
        .map(|r| {
            Ok(json!({
                "generation": r.try_get::<i32,_>("generation")?,
                "paused": r.try_get::<bool,_>("paused")?,
                "reason": r.try_get::<&str,_>("reason")?,
                "decidedBy": task_coordinator::person(&members, reader, r.try_get("decided_by")?),
                "decidedAt": r.try_get::<&str,_>("decided_at")?,
            }))
        })
        .collect::<Result<Vec<_>, Problem>>()?;
    let counts = sqlx::query(
        "SELECT (SELECT count(*) FROM agent_runs WHERE company_id=$1::text::uuid AND state='queued') AS queued,
                (SELECT count(*) FROM agent_runs WHERE company_id=$1::text::uuid AND state='running') AS running,
                (SELECT count(*) FROM pool_jobs WHERE company_id=$1::text::uuid AND status='leased') AS leased,
                (SELECT count(*) FROM task_run_intents WHERE company_id=$1::text::uuid AND state='active') AS deferred",
    )
    .bind(company)
    .fetch_one(&mut **tx)
    .await?;
    let latest = history.first().cloned().unwrap_or(Value::Null);
    let fleet: (bool, Option<String>) = sqlx::query_as(
        r#"SELECT stopped, to_char(since AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM platform_stop_state()"#,
    )
    .fetch_one(&mut **tx)
    .await?;
    let paused = latest["paused"] == true;
    let permitted = aicos_authz::can(role, "company.update");
    Ok(json!({
        "companyId": company,
        "generation": latest["generation"].as_i64().unwrap_or(0),
        "paused": paused,
        "reason": latest["reason"],
        "decidedBy": latest["decidedBy"],
        "decidedAt": latest["decidedAt"],
        "history": history,
        "inFlight": {
            "queuedRuns": counts.try_get::<i64,_>("queued")?,
            "runningRuns": counts.try_get::<i64,_>("running")?,
            "leasedPrivateJobs": counts.try_get::<i64,_>("leased")?,
            "deferredStarts": counts.try_get::<i64,_>("deferred")?,
        },
        "covers": COVERED,
        "doesNotCover": NOT_COVERED,
        "changePermitted": permitted,
        "fleet": {"stopped": fleet.0, "since": if fleet.0 { fleet.1 } else { None }},
    }))
}

async fn admission(
    app: &App,
    id: &RequestId,
    company: &str,
    req: Request,
) -> Result<Response, Problem> {
    let updating = req.method() == Method::PUT;
    let action = if updating {
        "company.update"
    } else {
        "company.read"
    };
    let mut ctx = scope(app, req.headers(), None, action).await?;
    let company = uuid_param("companyId", company)?;
    let update = if updating {
        Some((write::expected_or_zero(req.headers())?, decision(&req)?))
    } else {
        None
    };
    sqlx::query("SELECT 1 FROM companies WHERE id=$1::text::uuid")
        .bind(&company)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    if let Some((expected, (paused, reason))) = update {
        // Same lock the guard takes; read the generation only after holding it.
        sqlx::query("SELECT 1 FROM companies WHERE id=$1::text::uuid FOR NO KEY UPDATE")
            .bind(&company)
            .execute(&mut *ctx.tx)
            .await?;
        let latest: Option<(i32, bool)> = sqlx::query_as(
            "SELECT generation, paused FROM company_admission_decisions WHERE company_id=$1::text::uuid ORDER BY generation DESC LIMIT 1",
        )
        .bind(&company)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let (generation, current) = latest.unwrap_or((0, false));
        if i64::from(generation) != expected {
            return Err(Problem::PreconditionFailed(
                "Someone changed this company's admission since you read it; nothing was recorded. Reload to see the current decision.",
                None,
            ));
        }
        if current == paused {
            return Err(Problem::CodedConflict(
                "admission_unchanged",
                if paused {
                    "New task runs are already paused for this company; nothing was recorded."
                        .into()
                } else {
                    "This company already admits new task runs; nothing was recorded.".into()
                },
                None,
            ));
        }
        let next = generation + 1;
        sqlx::query("INSERT INTO company_admission_decisions (tenant_id,company_id,generation,paused,reason,decided_by)
            VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6::text::uuid)")
            .bind(&ctx.tenant).bind(&company).bind(next).bind(paused).bind(&reason).bind(&ctx.user)
            .execute(&mut *ctx.tx).await?;
        let action = if paused {
            "company.admission_paused"
        } else {
            "company.admission_resumed"
        };
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: &company,
            kind: "company",
            version: next,
        }
        .record(
            &mut ctx.tx,
            action,
            "CompanyAdmissionChanged",
            json!({"paused":paused,"reason":reason,"generation":next}),
            json!({"companyId":company,"paused":paused,"generation":next}),
        )
        .await?;
    }
    let body = view(&mut ctx.tx, &company, &ctx.user, &ctx.role).await?;
    ctx.tx.commit().await?;
    let etag = format!("\"{}\"", body["generation"]);
    Ok(([(header::ETAG, etag)], Entity(body)).into_response())
}

async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    admission(&app, &id, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
