//! Cowork 08c (reuses ADR-0225 and ADR-0237): the observed context and cost of one session turn.
//!
//! `GET /v1/cowork-sessions/{session_id}/turns/{turn_id}/usage` projects, under the caller's RLS,
//! the turn's actual run from the authoritative records only: the spend ledger
//! (`model_spend_reservations`, one row per physical provider call attempt), the 08b key-rotation
//! attempts (`model_key_run_attempts`, joined to their reservation by its ledger key so a rotated
//! call is never counted twice; a refused reference with no reservation is listed but never
//! charged), the `MODEL_REQUESTED` window the run recorded, and the route's declared context limit
//! (0206). Nothing is estimated here: a missing token count, price or limit stays `null`.
//!
//! Every read re-checks the session (404 once the caller lost it) and the turn's task and run in
//! the session's project (`unavailable` otherwise), exactly as the turn reads do. The snapshot
//! carries a `watermark`: a digest of everything it shows, so a refresh, a reconnect and a replay
//! of the same ledger state agree, and the turn event stream can tell a client when to refetch.
mod project;

use super::records::{self, iso, parse};
use super::turns;
use crate::resources::{Tx, input, query, scope, sha256, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
};
use axum::{
    Router,
    extract::{Extension, Path, RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};

pub fn router() -> Router<App> {
    Router::new().route(
        "/v1/cowork-sessions/{session_id}/turns/{turn_id}/usage",
        get(read),
    )
}

/// Provider call attempts projected per turn; beyond this the snapshot says it is truncated
/// (the totals still come from the whole ledger).
pub(super) const ATTEMPTS_MAX: i64 = 500;
const REFUSED_MAX: i64 = 200;

const ATTEMPTS: &str = concat!(
    "SELECT json_build_object('step',x.step,'temporal',x.attempt,'key',x.attempt_key,
       'route',x.route,'state',x.state,'keySequence',k.sequence,'disposition',k.disposition,
       'httpStatus',k.http_status,'inputTokens',x.prompt_tokens,'outputTokens',x.completion_tokens,
       'reservedMicros',x.reserved_micros,'settledMicros',x.settled_micros,
       'free',(x.prompt_per_1k_micros=0 AND x.completion_per_1k_micros=0),
       'at',",
    iso!("x.created_at"),
    ",'resolvedAt',",
    iso!("x.resolved_at"),
    ")::text
       FROM model_spend_reservations x
       LEFT JOIN model_key_run_attempts k ON k.tenant_id=x.tenant_id AND k.spend_key=x.attempt_key
      WHERE x.run_id=$1::text::uuid AND x.agent_run_id=$1::text::uuid
        AND x.project_id=$2::text::uuid
      ORDER BY x.created_at,x.attempt_key LIMIT $3"
);

/// Key-rotation attempts that reserved nothing (a reference that did not resolve).
const REFUSED: &str = concat!(
    "SELECT json_build_object('callKey',k.call_key,'keySequence',k.sequence,'route',k.route,
       'state',k.state,'disposition',k.disposition,'httpStatus',k.http_status,'at',",
    iso!("k.claimed_at"),
    ",'resolvedAt',",
    iso!("k.finished_at"),
    ")::text
       FROM model_key_run_attempts k
      WHERE k.run_id=$1::text::uuid AND k.company_id=$2::text::uuid AND k.spend_key IS NULL
      ORDER BY k.claimed_at,k.sequence LIMIT $3"
);

/// The whole ledger of the run: each reservation in exactly one bucket by its state, so a hold is
/// never added to its own settlement.
const TOTALS: &str = "
    SELECT coalesce(sum(settled_micros) FILTER (WHERE state='settled'),0)::bigint,
           coalesce(sum(reserved_micros) FILTER (WHERE state='held'),0)::bigint,
           coalesce(sum(reserved_micros) FILTER (WHERE state='ambiguous'),0)::bigint,
           (sum(prompt_tokens) FILTER (WHERE state='settled'))::bigint,
           (sum(completion_tokens) FILTER (WHERE state='settled'))::bigint,
           count(*) FILTER (WHERE state='settled' AND (prompt_tokens IS NULL OR completion_tokens IS NULL)),
           count(*) FILTER (WHERE state='settled'),
           count(*) FILTER (WHERE state='held'),
           count(*) FILTER (WHERE state='ambiguous'),
           count(*) FILTER (WHERE state='released'),
           count(*)
      FROM model_spend_reservations
     WHERE run_id=$1::text::uuid AND agent_run_id=$1::text::uuid AND project_id=$2::text::uuid";

/// The `TOTALS` row: settled, held and uncertain micros, input and output tokens, then counts of
/// unreported, settled, held, ambiguous, released and all reservations.
type TotalsRow = (
    i64,
    i64,
    i64,
    Option<i64>,
    Option<i64>,
    i64,
    i64,
    i64,
    i64,
    i64,
    i64,
);

struct TurnRow {
    company: String,
    project: String,
    run: String,
    task: String,
    state: String,
    max_charge: i64,
}

async fn turn_row(tx: &mut Tx, sid: &str, tid: &str) -> Result<TurnRow, Problem> {
    let (company, project, run, task, state, max_charge): (
        String,
        String,
        String,
        String,
        String,
        i64,
    ) = sqlx::query_as(
        "SELECT company_id::text,project_id::text,run_id::text,task_id::text,state,max_charge_micros
           FROM cowork_session_turns WHERE session_id=$1::text::uuid AND id=$2::text::uuid",
    )
    .bind(sid)
    .bind(tid)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    Ok(TurnRow {
        company,
        project,
        run,
        task,
        state,
        max_charge,
    })
}

/// Whether the caller can still see the turn's run and its task in the session's project.
async fn run_visible(tx: &mut Tx, t: &TurnRow) -> Result<bool, Problem> {
    Ok(sqlx::query_scalar::<_, i32>(
        "SELECT 1 FROM agent_runs r
           JOIN tasks k ON k.tenant_id=r.tenant_id AND k.id=r.task_id
          WHERE r.id=$1::text::uuid AND k.id=$2::text::uuid AND k.project_id=$3::text::uuid
            AND r.project_id=$3::text::uuid AND r.company_id=$4::text::uuid",
    )
    .bind(&t.run)
    .bind(&t.task)
    .bind(&t.project)
    .bind(&t.company)
    .fetch_optional(&mut **tx)
    .await?
    .is_some())
}

async fn rows(
    tx: &mut Tx,
    sql: &'static str,
    a: &str,
    b: &str,
    limit: i64,
) -> Result<Vec<Value>, Problem> {
    let raw: Vec<String> = sqlx::query_scalar(sql)
        .bind(a)
        .bind(b)
        .bind(limit)
        .fetch_all(&mut **tx)
        .await?;
    raw.iter().map(|r| parse(r)).collect()
}

/// The authorized usage of the run of a visible turn: per-call breakdown, latest context,
/// ledger totals and the watermark over all of it.
async fn snapshot(tx: &mut Tx, t: &TurnRow) -> Result<Value, Problem> {
    let mut attempts = rows(tx, ATTEMPTS, &t.run, &t.project, ATTEMPTS_MAX + 1).await?;
    let truncated = attempts.len() as i64 > ATTEMPTS_MAX;
    attempts.truncate(ATTEMPTS_MAX as usize);
    let refused = rows(tx, REFUSED, &t.run, &t.company, REFUSED_MAX).await?;
    let raw_windows: Vec<(i32, String)> = sqlx::query_as(
        "SELECT seq,(payload->'window')::text FROM run_events
          WHERE run_id=$1::text::uuid AND type='MODEL_REQUESTED' AND payload ? 'window'",
    )
    .bind(&t.run)
    .fetch_all(&mut **tx)
    .await?;
    let windows = raw_windows
        .iter()
        .map(|(s, w)| parse(w).map(|w| (*s, w)))
        .collect::<Result<Vec<_>, _>>()?;
    let mut routes: Vec<String> = attempts
        .iter()
        .filter_map(|a| a["route"].as_str().map(str::to_owned))
        .collect();
    routes.sort();
    routes.dedup();
    let limits: Vec<(String, Option<i32>)> = sqlx::query_as(
        "SELECT DISTINCT ON (route) route,context_limit_tokens FROM model_capability_declarations
          WHERE company_id=$1::text::uuid AND route=ANY($2) ORDER BY route,revision DESC",
    )
    .bind(&t.company)
    .bind(&routes)
    .fetch_all(&mut **tx)
    .await?;
    let (settled, held, uncertain, input, output, unreported, n_settled, n_held, n_amb, n_rel, n): TotalsRow = sqlx::query_as(TOTALS)
        .bind(&t.run)
        .bind(&t.project)
        .fetch_one(&mut **tx)
        .await?;
    let reported = n_settled - unreported;
    let totals = json!({
        "settledMicros": settled,
        "heldMicros": held,
        "uncertainMicros": uncertain,
        // Only calls whose provider reported usage; `unreportedCalls` were settled without it.
        "inputTokens": if reported > 0 { input } else { None },
        "outputTokens": if reported > 0 { output } else { None },
        "unreportedCalls": unreported,
        "attempts": {"settled": n_settled, "held": n_held, "ambiguous": n_amb, "released": n_rel, "all": n},
    });
    let p = project::project(&attempts, &refused, &windows, &limits);
    let body = json!({"calls": p.calls, "context": p.context, "totals": totals,
        "truncated": truncated, "observedAt": p.observed_at});
    let watermark = sha256(&format!("aicos turn usage v1\n{body}"));
    let mut out = body;
    out["watermark"] = json!(watermark);
    Ok(out)
}

/// The usage watermark of the turn of `run`, for the event stream's refresh marker. `None` when
/// the run is not one of the caller's visible turns.
pub(crate) async fn watermark(
    tx: &mut Tx,
    sid: &str,
    tid: &str,
) -> Result<Option<String>, Problem> {
    let t = match turn_row(tx, sid, tid).await {
        Ok(t) => t,
        Err(Problem::Missing) => return Ok(None),
        Err(e) => return Err(e),
    };
    if !run_visible(tx, &t).await? {
        return Ok(None);
    }
    Ok(snapshot(tx, &t).await?["watermark"]
        .as_str()
        .map(str::to_owned))
}

/// `GET /v1/cowork-sessions/{session_id}/turns/{turn_id}/usage` (project.read).
async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, turn_id)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    usage(
        &app,
        &headers,
        &session,
        &turn_id,
        raw.as_deref().unwrap_or(""),
    )
    .await
    .unwrap_or_else(|e| e.response(&id))
}

async fn usage(
    app: &App,
    headers: &HeaderMap,
    session: &str,
    turn_id: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let sid = uuid_param("sessionId", session)?;
    let tid = uuid_param("turnId", turn_id)?;
    let fields = query::fields(raw);
    let mut errors = Vec::new();
    input::check_keys(&fields, &[], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    records::session(&mut ctx.tx, &sid, false).await?;
    turns::sync(&mut ctx.tx, &ctx.tenant, &tid).await?;
    let t = turn_row(&mut ctx.tx, &sid, &tid).await?;
    let base = json!({
        "sessionId": sid,
        "turnId": tid,
        "runId": t.run,
        "turnState": t.state,
        "currency": "USD",
        "maximumChargeMicros": t.max_charge,
    });
    let mut out = base;
    if !run_visible(&mut ctx.tx, &t).await? {
        ctx.tx.commit().await?;
        out["result"] = json!("unavailable");
        for k in ["watermark", "observedAt", "context", "totals"] {
            out[k] = Value::Null;
        }
        out["calls"] = json!([]);
        out["truncated"] = json!(false);
        return Ok(Entity(out).into_response());
    }
    let snap = snapshot(&mut ctx.tx, &t).await?;
    ctx.tx.commit().await?;
    out["result"] = json!("observed");
    if let Value::Object(m) = snap {
        for (k, v) in m {
            out[k.as_str()] = v;
        }
    }
    Ok(Entity(out).into_response())
}
