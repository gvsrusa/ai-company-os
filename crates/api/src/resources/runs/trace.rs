//! ADR-0200: a run's trace, read from the durable span outbox (tenant RLS applies): the run's own
//! spans, those of its review runs, and the company pause/resume decisions made while it ran.
//! Each span names its observer and whether it has reached the collector yet.
use super::super::Tx;
use crate::http::Problem;
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};

const MAX_RUNS: i64 = 20;
const MAX_SPANS: usize = 2000;
const MAX_DECISIONS: i64 = 100;

macro_rules! columns {
    () => {
        r#"s.run_id::text AS run_id,s.trace_id,s.span_id,s.parent_span_id,s.name,s.effect_id,
    s.observer,s.status,s.attributes::text AS attributes,s.links::text AS links,s.export_attempts,s.last_export_error,
    to_char(s.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started_at,
    to_char(s.ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ended_at,
    to_char(s.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS recorded_at,
    to_char(s.exported_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS exported_at"#
    };
}

fn json_text(r: &PgRow, column: &str) -> Result<Value, sqlx::Error> {
    serde_json::from_str(r.try_get::<&str, _>(column)?).map_err(|e| sqlx::Error::Decode(e.into()))
}

fn span(r: &PgRow) -> Result<Value, sqlx::Error> {
    let exported: Option<String> = r.try_get("exported_at")?;
    Ok(json!({
        "traceId": r.try_get::<&str, _>("trace_id")?,
        "spanId": r.try_get::<&str, _>("span_id")?,
        "parentSpanId": r.try_get::<Option<&str>, _>("parent_span_id")?,
        "name": r.try_get::<&str, _>("name")?,
        "effectId": r.try_get::<&str, _>("effect_id")?,
        "observer": r.try_get::<&str, _>("observer")?,
        "status": r.try_get::<&str, _>("status")?,
        "startedAt": r.try_get::<&str, _>("started_at")?,
        "endedAt": r.try_get::<&str, _>("ended_at")?,
        "recordedAt": r.try_get::<&str, _>("recorded_at")?,
        "attributes": json_text(r, "attributes")?,
        "links": json_text(r, "links")?,
        "export": {
            "state": if exported.is_some() { "exported" } else { "pending" },
            "exportedAt": exported,
            "attempts": r.try_get::<i32, _>("export_attempts")?,
            "lastError": r.try_get::<Option<&str>, _>("last_export_error")?,
        },
    }))
}

pub(super) async fn read(tx: &mut Tx, tenant: &str, run: &str) -> Result<Value, Problem> {
    let runs: Vec<(String, Option<String>, String)> = sqlx::query_as(
        "SELECT id::text,review_of_run_id::text,md5('aicos-trace:run:'||id::text) FROM agent_runs
          WHERE tenant_id=$1::text::uuid AND (id=$2::text::uuid OR review_of_run_id=$2::text::uuid)
          ORDER BY (id=$2::text::uuid) DESC,created_at,id LIMIT $3",
    )
    .bind(tenant)
    .bind(run)
    .bind(MAX_RUNS + 1)
    .fetch_all(&mut **tx)
    .await?;
    let mut truncated = runs.len() as i64 > MAX_RUNS;
    let runs: Vec<_> = runs.into_iter().take(MAX_RUNS as usize).collect();
    let ids: Vec<&str> = runs.iter().map(|r| r.0.as_str()).collect();
    let rows = sqlx::query(concat!(
        "SELECT ",
        columns!(),
        " FROM trace_spans s
          WHERE s.tenant_id=$1::text::uuid AND s.run_id=ANY($2::text[]::uuid[])
          ORDER BY s.started_at,s.id LIMIT $3"
    ))
    .bind(tenant)
    .bind(&ids)
    .bind((MAX_SPANS + 1) as i64)
    .fetch_all(&mut **tx)
    .await?;
    truncated |= rows.len() > MAX_SPANS;
    let decisions = sqlx::query(concat!(
        "SELECT ",
        columns!(),
        " FROM trace_spans s
           JOIN (SELECT r.company_id,min(r.created_at) AS from_at,
                        CASE WHEN bool_and(r.ended_at IS NOT NULL) THEN max(r.ended_at) END AS to_at
                   FROM agent_runs r WHERE r.tenant_id=$1::text::uuid AND r.id=ANY($2::text[]::uuid[])
                  GROUP BY r.company_id) w ON w.company_id=s.company_id
          WHERE s.tenant_id=$1::text::uuid AND s.name IN ('company.paused','company.resumed')
            AND s.started_at>=w.from_at AND (w.to_at IS NULL OR s.started_at<=w.to_at)
          ORDER BY s.started_at,s.id LIMIT $3"
    ))
    .bind(tenant)
    .bind(&ids)
    .bind(MAX_DECISIONS)
    .fetch_all(&mut **tx)
    .await?;

    let (mut pending, mut exported) = (0usize, 0usize);
    let mut oldest: Option<String> = None;
    let mut tally = |r: &PgRow| -> Result<(), sqlx::Error> {
        if r.try_get::<Option<&str>, _>("exported_at")?.is_some() {
            exported += 1;
        } else {
            pending += 1;
            let at: String = r.try_get("recorded_at")?;
            if oldest.as_ref().is_none_or(|o| at < *o) {
                oldest = Some(at);
            }
        }
        Ok(())
    };
    let mut by_run: std::collections::HashMap<String, Vec<Value>> = Default::default();
    for r in rows.iter().take(MAX_SPANS) {
        tally(r)?;
        let id: Option<String> = r.try_get("run_id")?;
        by_run
            .entry(id.unwrap_or_default())
            .or_default()
            .push(span(r)?);
    }
    let mut company = Vec::with_capacity(decisions.len());
    for r in &decisions {
        tally(r)?;
        company.push(span(r)?);
    }
    let mut out = Vec::with_capacity(runs.len());
    for (id, review_of, trace) in &runs {
        out.push(json!({
            "runId": id,
            "reviewOfRunId": review_of,
            "traceId": trace,
            "spans": by_run.remove(id).unwrap_or_default(),
        }));
    }
    Ok(json!({
        "runId": run,
        "traceId": runs.first().map(|r| r.2.clone()),
        "runs": out,
        "companyDecisions": company,
        "export": {"pending": pending, "exported": exported, "oldestPendingAt": oldest},
        "truncated": truncated,
    }))
}
