//! `GET/PUT /v1/companies/{company_id}/admission-limits` (ADR-0221): the owner's authorization of
//! unattended paid work for one company, what it has committed, and this company's own waiting,
//! held, admitted and unresolved requests. Nothing about other tenants is read or returned.
use super::super::{Tx, change::Change, input, scope, task_coordinator, uuid_param, write};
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

/// Pilot ceilings (DECISIONS §2): $1 per occurrence, $10 per company per rolling 24 h.
pub(crate) const MAX_PER_OCCURRENCE: i64 = 1_000_000;
pub(crate) const MAX_ROLLING_24H: i64 = 10_000_000;
pub(crate) const MAX_EXPIRY_DAYS: i64 = 30;

pub fn router() -> Router<App> {
    Router::new().route(
        "/v1/companies/{company_id}/admission-limits",
        get(handle).put(handle),
    )
}

async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    limits(&app, &id, &company, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

pub(crate) struct Update {
    pub per: i64,
    pub rolling: i64,
    pub expires: chrono::DateTime<chrono::Utc>,
}

/// Validates the body of a PUT: integer microdollars within the pilot ceilings, per occurrence
/// no more than the rolling limit, and an expiry in the future and at most 30 days ahead.
pub(crate) fn parse(
    obj: &serde_json::Map<String, Value>,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<Update, Vec<Value>> {
    let mut errors = Vec::new();
    let micros = |key: &str, max: i64, errors: &mut Vec<Value>| -> Option<i64> {
        match obj
            .get(key)
            .filter(|v| v.is_i64() || v.is_u64())
            .and_then(Value::as_i64)
        {
            Some(v) if (0..=max).contains(&v) => Some(v),
            _ => {
                errors.push(issue(key, &format!("Expected an integer from 0 to {max}")));
                None
            }
        }
    };
    let per = micros("perOccurrenceMicros", MAX_PER_OCCURRENCE, &mut errors);
    let rolling = micros("rolling24hMicros", MAX_ROLLING_24H, &mut errors);
    if let (Some(p), Some(r)) = (per, rolling)
        && p > r
    {
        errors.push(issue(
            "perOccurrenceMicros",
            "Must not exceed the rolling 24 h limit",
        ));
    }
    let expires = obj
        .get("expiresAt")
        .and_then(Value::as_str)
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.with_timezone(&chrono::Utc));
    match expires {
        None => errors.push(issue("expiresAt", "Expected an ISO 8601 timestamp")),
        Some(e) if e <= now => errors.push(issue("expiresAt", "Must be in the future")),
        Some(e) if e > now + chrono::Duration::days(MAX_EXPIRY_DAYS) => {
            errors.push(issue("expiresAt", "Must be at most 30 days from now"))
        }
        Some(_) => {}
    }
    input::check_keys(
        obj,
        &["perOccurrenceMicros", "rolling24hMicros", "expiresAt"],
        &mut errors,
    );
    match (per, rolling, expires) {
        (Some(per), Some(rolling), Some(expires)) if errors.is_empty() => Ok(Update {
            per,
            rolling,
            expires,
        }),
        _ => Err(errors),
    }
}

pub(super) fn disposition(state: &str) -> &'static str {
    match state {
        "queued" => "queued",
        "held" => "held",
        "admitted" => "admitted",
        "expired" => "expired",
        "settled" => "settled",
        _ => "reconciliationRequired",
    }
}

async fn view(tx: &mut Tx, company: &str, reader: &str, role: &str) -> Result<Value, Problem> {
    let members = task_coordinator::members(tx).await?;
    let l = sqlx::query(r#"SELECT version, per_occurrence_micros, rolling_24h_micros, authorized_by::text,
                to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at,
                to_char(authorized_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS authorized_at,
                expires_at > clock_timestamp() AS current
           FROM company_admission_limits WHERE company_id=$1::text::uuid"#)
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?;
    let usage = sqlx::query(
        "SELECT coalesce(sum(s.settled_micros) FILTER (WHERE s.state <> 'settled' OR s.settled_at > clock_timestamp() - interval '24 hours'), 0)::bigint AS settled,
                coalesce(sum(s.outstanding_micros) FILTER (WHERE s.state <> 'settled'), 0)::bigint AS outstanding,
                coalesce(sum(greatest(0, s.reserved_micros - s.settled_micros - s.outstanding_micros)) FILTER (WHERE s.state = 'admitted'), 0)::bigint AS open
           FROM admission_reservations s JOIN admission_requests q ON q.id=s.request_id
          WHERE q.company_id=$1::text::uuid AND s.resource_kind='spend'",
    )
    .bind(company)
    .fetch_one(&mut **tx)
    .await?;
    let counts = sqlx::query(
        "SELECT count(*) FILTER (WHERE state='queued') AS queued, count(*) FILTER (WHERE state='held') AS held,
                count(*) FILTER (WHERE state='admitted') AS admitted,
                count(*) FILTER (WHERE state='reconciliation_required') AS unresolved,
                count(*) FILTER (WHERE state='expired' AND ended_at > clock_timestamp() - interval '24 hours') AS expired
           FROM admission_requests WHERE company_id=$1::text::uuid",
    )
    .bind(company)
    .fetch_one(&mut **tx)
    .await?;
    let rows = sqlx::query(r#"SELECT q.id::text, q.run_id::text, q.task_id::text, t.title, q.state, q.reason, q.bound, q.attended,
                to_char(q.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS received_at,
                to_char(q.queued_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS queued_at,
                to_char(q.deadline_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS deadline_at,
                to_char(q.admitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS admitted_at,
                s.reserved_micros, s.settled_micros, s.outstanding_micros
           FROM admission_requests q JOIN tasks t ON t.id=q.task_id
           LEFT JOIN admission_reservations s ON s.request_id=q.id AND s.resource_kind='spend'
          WHERE q.company_id=$1::text::uuid AND (q.state IN ('queued','held','reconciliation_required')
                OR (q.state='expired' AND q.ended_at > clock_timestamp() - interval '24 hours'))
          ORDER BY CASE q.state WHEN 'reconciliation_required' THEN 0 WHEN 'held' THEN 1 WHEN 'queued' THEN 2 ELSE 3 END,
                   q.queued_at, q.id
          LIMIT 50"#)
    .bind(company)
    .fetch_all(&mut **tx)
    .await?;
    let requests = rows
        .iter()
        .map(|r| {
            Ok(json!({
                "requestId": r.try_get::<&str,_>("id")?,
                "runId": r.try_get::<&str,_>("run_id")?,
                "taskId": r.try_get::<&str,_>("task_id")?,
                "taskTitle": r.try_get::<&str,_>("title")?,
                "disposition": disposition(r.try_get("state")?),
                "reason": r.try_get::<Option<&str>,_>("reason")?.map(reason),
                "bound": r.try_get::<Option<&str>,_>("bound")?,
                "attended": r.try_get::<bool,_>("attended")?,
                "receivedAt": r.try_get::<&str,_>("received_at")?,
                "queuedAt": r.try_get::<&str,_>("queued_at")?,
                "deadlineAt": r.try_get::<&str,_>("deadline_at")?,
                "admittedAt": r.try_get::<Option<&str>,_>("admitted_at")?,
                "reservedMicros": r.try_get::<Option<i64>,_>("reserved_micros")?,
                "settledMicros": r.try_get::<Option<i64>,_>("settled_micros")?,
                "outstandingMicros": r.try_get::<Option<i64>,_>("outstanding_micros")?,
            }))
        })
        .collect::<Result<Vec<_>, Problem>>()?;
    let (version, per, rolling, expires, by, at, current) = match &l {
        Some(l) => (
            l.try_get::<i32, _>("version")?,
            l.try_get::<i64, _>("per_occurrence_micros")?,
            l.try_get::<i64, _>("rolling_24h_micros")?,
            Some(l.try_get::<String, _>("expires_at")?),
            Some(task_coordinator::person(
                &members,
                reader,
                l.try_get("authorized_by")?,
            )),
            Some(l.try_get::<String, _>("authorized_at")?),
            l.try_get::<bool, _>("current")?,
        ),
        None => (0, 0, 0, None, None, None, false),
    };
    let settled: i64 = usage.try_get("settled")?;
    let outstanding: i64 = usage.try_get("outstanding")?;
    let open: i64 = usage.try_get("open")?;
    let effective = if current && per > 0 { rolling } else { 0 };
    Ok(json!({
        "companyId": company,
        "version": version,
        "perOccurrenceMicros": per,
        "rolling24hMicros": rolling,
        "expiresAt": expires,
        "authorizedBy": by,
        "authorizedAt": at,
        "status": if version == 0 { "none" } else if !current { "expired" } else if per == 0 { "revoked" } else { "active" },
        "ceilings": {"perOccurrenceMicros": MAX_PER_OCCURRENCE, "rolling24hMicros": MAX_ROLLING_24H, "maxExpiryDays": MAX_EXPIRY_DAYS},
        "usage": {
            "settledMicros24h": settled,
            "outstandingMicros": outstanding,
            "openEnvelopeMicros": open,
            "remainingMicros": (effective - settled - outstanding - open).max(0),
        },
        "counts": {
            "queued": counts.try_get::<i64,_>("queued")?,
            "held": counts.try_get::<i64,_>("held")?,
            "admitted": counts.try_get::<i64,_>("admitted")?,
            "reconciliationRequired": counts.try_get::<i64,_>("unresolved")?,
            "expired24h": counts.try_get::<i64,_>("expired")?,
        },
        "requests": requests,
        "changePermitted": role == "owner",
    }))
}

/// Contract reason names (camelCase) for the stored snake_case reasons.
pub(super) fn reason(stored: &str) -> &'static str {
    match stored {
        "capacity" => "capacity",
        "paused" => "paused",
        "fleet_stopped" => "fleetStopped",
        "budget_exhausted" => "budgetExhausted",
        "mandate_exhausted" => "mandateExhausted",
        "project_cap" => "projectCap",
        "parent_exhausted" => "parentExhausted",
        "deadline" => "deadline",
        "unknown_outcome" => "unknownOutcome",
        _ => "runEnded",
    }
}

async fn limits(
    app: &App,
    id: &RequestId,
    company: &str,
    req: Request,
) -> Result<Response, Problem> {
    let updating = req.method() == Method::PUT;
    let mut ctx = scope(
        app,
        req.headers(),
        None,
        if updating {
            "company.update"
        } else {
            "company.read"
        },
    )
    .await?;
    let company = uuid_param("companyId", company)?;
    let update = if updating {
        if ctx.role != "owner" {
            return Err(Problem::ForbiddenDetail(
                "Only an owner can authorize unattended paid work.",
            ));
        }
        let expected = write::expected_or_zero(req.headers())?;
        let body = input::object(&req)?;
        let parsed = parse(body, chrono::Utc::now()).map_err(input::invalid)?;
        Some((expected, parsed))
    } else {
        None
    };
    sqlx::query("SELECT 1 FROM companies WHERE id=$1::text::uuid")
        .bind(&company)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    if let Some((expected, u)) = update {
        // The company row first (the order an admission of this company takes).
        sqlx::query("SELECT 1 FROM companies WHERE id=$1::text::uuid FOR SHARE")
            .bind(&company)
            .execute(&mut *ctx.tx)
            .await?;
        let expected = i32::try_from(expected).map_err(|_| {
            Problem::PreconditionFailed(
                "Someone changed this company's unattended limits since you read them; nothing was recorded. Reload to see the current limits.",
                None,
            )
        })?;
        let version: Option<i32> =
            sqlx::query_scalar("SELECT auth.admission_limits_set($1::text::uuid,$2,$3,$4,$5)")
                .bind(&company)
                .bind(expected)
                .bind(u.per)
                .bind(u.rolling)
                .bind(u.expires)
                .fetch_one(&mut *ctx.tx)
                .await?;
        let Some(version) = version else {
            return Err(Problem::PreconditionFailed(
                "Someone changed this company's unattended limits since you read them; nothing was recorded. Reload to see the current limits.",
                None,
            ));
        };
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: &company,
            kind: "company",
            version,
        }
        .record(
            &mut ctx.tx,
            "company.admission_limits_set",
            "CompanyAdmissionLimitsChanged",
            json!({"perOccurrenceMicros":u.per,"rolling24hMicros":u.rolling,"expiresAt":u.expires.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),"version":version}),
            json!({"companyId":company,"version":version}),
        )
        .await?;
    }
    let body = view(&mut ctx.tx, &company, &ctx.user, &ctx.role).await?;
    ctx.tx.commit().await?;
    let etag = format!("\"{}\"", body["version"]);
    Ok(([(header::ETAG, etag)], Entity(body)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obj(v: Value) -> serde_json::Map<String, Value> {
        v.as_object().cloned().unwrap()
    }
    fn now() -> chrono::DateTime<chrono::Utc> {
        chrono::DateTime::parse_from_rfc3339("2026-12-07T00:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc)
    }

    #[test]
    fn accepts_the_pilot_ceilings() {
        let u = parse(
            &obj(json!({"perOccurrenceMicros":1_000_000,"rolling24hMicros":10_000_000,"expiresAt":"2026-12-20T00:00:00Z"})),
            now(),
        )
        .ok()
        .unwrap();
        assert_eq!((u.per, u.rolling), (1_000_000, 10_000_000));
    }

    #[test]
    fn refuses_above_the_ceilings_and_bad_shapes() {
        for body in [
            json!({"perOccurrenceMicros":1_000_001,"rolling24hMicros":10_000_000,"expiresAt":"2026-12-20T00:00:00Z"}),
            json!({"perOccurrenceMicros":1,"rolling24hMicros":10_000_001,"expiresAt":"2026-12-20T00:00:00Z"}),
            json!({"perOccurrenceMicros":2,"rolling24hMicros":1,"expiresAt":"2026-12-20T00:00:00Z"}),
            json!({"perOccurrenceMicros":-1,"rolling24hMicros":1,"expiresAt":"2026-12-20T00:00:00Z"}),
            json!({"perOccurrenceMicros":0.5,"rolling24hMicros":1,"expiresAt":"2026-12-20T00:00:00Z"}),
            json!({"perOccurrenceMicros":"1","rolling24hMicros":1,"expiresAt":"2026-12-20T00:00:00Z"}),
            json!({"perOccurrenceMicros":1,"rolling24hMicros":1,"expiresAt":"2026-12-06T00:00:00Z"}),
            json!({"perOccurrenceMicros":1,"rolling24hMicros":1,"expiresAt":"2027-01-07T00:00:01Z"}),
            json!({"perOccurrenceMicros":1,"rolling24hMicros":1,"expiresAt":"soon"}),
            json!({"perOccurrenceMicros":1,"rolling24hMicros":1,"expiresAt":"2026-12-20T00:00:00Z","tenantId":"x"}),
        ] {
            assert!(parse(&obj(body.clone()), now()).is_err(), "{body}");
        }
    }

    #[test]
    fn dispositions_and_reasons_use_contract_names() {
        assert_eq!(
            disposition("reconciliation_required"),
            "reconciliationRequired"
        );
        assert_eq!(reason("fleet_stopped"), "fleetStopped");
        assert_eq!(reason("unknown_outcome"), "unknownOutcome");
    }
}
