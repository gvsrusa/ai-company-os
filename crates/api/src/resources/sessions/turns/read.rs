//! A session's turns, one turn's durable projection and its resumable event stream. Every read
//! re-checks the session (RLS, 404 once the caller lost it), then the turn's task and run in the
//! session's project; when those are no longer visible the delivery is cut off (`unavailable`).
use super::*;
use std::time::{SystemTime, UNIX_EPOCH};

const LIST_MAX: i64 = 50;

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// A stream position `{after, at}` from an opened cursor.
pub(super) fn position(raw: &str) -> Option<(i32, i64)> {
    let v: Value = serde_json::from_str(raw).ok()?;
    let after = v["after"]
        .as_i64()
        .filter(|n| (0..=i32::MAX as i64).contains(n))?;
    let at = v["at"].as_i64().filter(|n| *n > 0)?;
    Some((after as i32, at))
}

pub(super) fn expired(at: i64, now: i64) -> bool {
    now - at > CURSOR_TTL_SECS || at - now > 60
}

/// How a stream stands after the events delivered so far.
pub(super) fn result(more: bool, turn_state: &str, run_state: Option<&str>) -> &'static str {
    if more {
        "live"
    } else if matches!(turn_state, "completed" | "failed" | "cancelled") {
        "terminal"
    } else if matches!(run_state, Some("succeeded" | "failed" | "cancelled")) {
        // The run ended without a terminal event reaching this turn.
        "interrupted"
    } else {
        "live"
    }
}

/// The run of the turn, if the caller can still see it and its task in the session's project.
async fn run_view(tx: &mut Tx, t: &Turn) -> Result<Option<Value>, Problem> {
    let row: Option<(String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT r.state,r.outcome,r.output FROM agent_runs r
           JOIN tasks k ON k.tenant_id=r.tenant_id AND k.id=r.task_id
          WHERE r.id=$1::text::uuid AND k.id=$2::text::uuid AND k.project_id=$3::text::uuid
            AND r.project_id=$3::text::uuid",
    )
    .bind(&t.run)
    .bind(&t.task)
    .bind(&t.project)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(
        row.map(
            |(state, outcome, output)| json!({"state":state,"outcome":outcome,"output":output}),
        ),
    )
}

static EVENTS_AFTER: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT {} FROM cowork_session_turn_events e
          WHERE e.turn_id=$1::text::uuid AND e.sequence>$2 ORDER BY e.sequence LIMIT $3",
        *EVENT_JSON
    )
});
static TURN_LIST: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT {} FROM cowork_session_turns t WHERE t.session_id=$1::text::uuid
          ORDER BY t.created_at DESC,t.id DESC LIMIT $2",
        *TURN_JSON
    )
});

async fn events_after(
    tx: &mut Tx,
    turn: &str,
    after: i32,
    limit: i64,
) -> Result<Vec<Value>, Problem> {
    let rows: Vec<String> = sqlx::query_scalar(EVENTS_AFTER.as_str())
        .bind(turn)
        .bind(after)
        .bind(limit)
        .fetch_all(&mut **tx)
        .await?;
    rows.iter().map(|r| parse(r)).collect()
}

fn seal(app: &App, scope: &str, after: i32) -> String {
    app.cursors
        .seal(scope, &json!({"after":after,"at":now_secs()}).to_string())
}

/// `GET /v1/cowork-sessions/{session_id}/turns` (project.read): the newest turns of the session.
pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    headers: HeaderMap,
) -> Response {
    list_turns(&app, &headers, &session)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn list_turns(app: &App, headers: &HeaderMap, session: &str) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let sid = uuid_param("sessionId", session)?;
    records::session(&mut ctx.tx, &sid, false).await?;
    let live: Vec<String> = sqlx::query_scalar(
        "SELECT id::text FROM cowork_session_turns
          WHERE session_id=$1::text::uuid AND state IN ('queued','running')
          ORDER BY created_at DESC LIMIT $2",
    )
    .bind(&sid)
    .bind(LIST_MAX)
    .fetch_all(&mut *ctx.tx)
    .await?;
    for t in &live {
        sync(&mut ctx.tx, &ctx.tenant, t).await?;
    }
    let rows: Vec<String> = sqlx::query_scalar(TURN_LIST.as_str())
        .bind(&sid)
        .bind(LIST_MAX)
        .fetch_all(&mut *ctx.tx)
        .await?;
    ctx.tx.commit().await?;
    let items = rows
        .iter()
        .map(|r| parse(r))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Entity(json!({"sessionId":sid,"items":items})).into_response())
}

/// `GET /v1/cowork-sessions/{session_id}/turns/{turn_id}` (project.read): the turn with its pins
/// as they stand now, its durable projection from the start (up to 1000 events), the run's state
/// and final output, and a cursor to continue the stream from the last event shown.
pub(super) async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, turn_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    read_detail(&app, &headers, &session, &turn_id)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn read_detail(
    app: &App,
    headers: &HeaderMap,
    session: &str,
    turn_id: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let sid = uuid_param("sessionId", session)?;
    let tid = uuid_param("turnId", turn_id)?;
    records::session(&mut ctx.tx, &sid, false).await?;
    sync(&mut ctx.tx, &ctx.tenant, &tid).await?;
    let t = turn(&mut ctx.tx, &sid, &tid).await?;
    let mut tj = t.json.clone();
    tj["pins"] = Value::Array(pin_states(&mut ctx.tx, &t.project, &t.pins).await?);
    let run = run_view(&mut ctx.tx, &t).await?;
    let (events, after) = if run.is_some() {
        let events = events_after(&mut ctx.tx, &tid, 0, PROJECTION_MAX).await?;
        let after = events
            .last()
            .and_then(|e| e["sequence"].as_i64())
            .unwrap_or(0) as i32;
        (events, after)
    } else {
        (Vec::new(), 0)
    };
    ctx.tx.commit().await?;
    let state = tj["state"].as_str().unwrap_or("queued").to_owned();
    let (outcome, cursor) = match &run {
        None => ("unavailable", None),
        Some(r) => (
            result(after < t.last, &state, r["state"].as_str()),
            Some(seal(
                app,
                &cursor_scope(&ctx.tenant, &ctx.user, &sid, &tid),
                after,
            )),
        ),
    };
    Ok(Entity(json!({
        "turn": tj,
        "events": events,
        "result": outcome,
        "cursor": cursor,
        "run": run,
    }))
    .into_response())
}

struct EventsQuery {
    cursor: Option<String>,
    limit: i64,
}

fn events_query(raw: &str) -> Result<EventsQuery, Problem> {
    let fields = query::fields(raw);
    let mut errors = Vec::new();
    let cursor = match fields.get("cursor") {
        Some(Value::String(s)) if !s.is_empty() && s.chars().count() <= 512 => Some(s.clone()),
        Some(_) => {
            errors.push(issue("cursor", "A cursor is 1 to 512 characters"));
            None
        }
        None => None,
    };
    let limit = query::integer(&fields, "limit", 100, 1, Some(EVENTS_PAGE_MAX), &mut errors);
    input::check_keys(&fields, &["cursor", "limit"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(EventsQuery { cursor, limit })
}

/// `GET /v1/cowork-sessions/{session_id}/turns/{turn_id}/events?cursor=&limit=` (project.read):
/// the events after the cursor's position, in turn order, and the cursor to continue from.
/// Without a cursor the stream starts at the beginning. A cursor is bound to this caller, session
/// and turn (else 400); one older than 15 minutes answers `cursorExpired` with no events, and the
/// client reloads the projection from the turn detail.
pub(super) async fn events(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, turn_id)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    stream(
        &app,
        &headers,
        &session,
        &turn_id,
        raw.as_deref().unwrap_or(""),
    )
    .await
    .unwrap_or_else(|e| e.response(&id))
}

async fn stream(
    app: &App,
    headers: &HeaderMap,
    session: &str,
    turn_id: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let sid = uuid_param("sessionId", session)?;
    let tid = uuid_param("turnId", turn_id)?;
    let q = events_query(raw)?;
    let scope_key = cursor_scope(&ctx.tenant, &ctx.user, &sid, &tid);
    let after = match &q.cursor {
        None => Some(0),
        Some(c) => {
            let (after, at) = app
                .cursors
                .open(&scope_key, c)
                .and_then(|raw| position(&raw))
                .ok_or(Problem::Cursor)?;
            (!expired(at, now_secs())).then_some(after)
        }
    };
    records::session(&mut ctx.tx, &sid, false).await?;
    sync(&mut ctx.tx, &ctx.tenant, &tid).await?;
    let t = turn(&mut ctx.tx, &sid, &tid).await?;
    let state = t.json["state"].as_str().unwrap_or("queued").to_owned();
    let base = json!({"sessionId":sid,"turnId":tid,"turnState":state,"lastSequence":t.last});
    let Some(after) = after else {
        ctx.tx.commit().await?;
        let mut out = base;
        out["result"] = json!("cursorExpired");
        out["items"] = json!([]);
        out["cursor"] = Value::Null;
        return Ok(Entity(out).into_response());
    };
    let Some(run) = run_view(&mut ctx.tx, &t).await? else {
        ctx.tx.commit().await?;
        let mut out = base;
        out["result"] = json!("unavailable");
        out["items"] = json!([]);
        out["cursor"] = Value::Null;
        return Ok(Entity(out).into_response());
    };
    let items = events_after(&mut ctx.tx, &tid, after, q.limit).await?;
    let usage = super::super::usage::watermark(&mut ctx.tx, &sid, &tid).await?;
    ctx.tx.commit().await?;
    let next = items
        .last()
        .and_then(|e| e["sequence"].as_i64())
        .map_or(after, |n| n as i32);
    let mut out = base;
    out["result"] = json!(result(next < t.last, &state, run["state"].as_str()));
    out["items"] = Value::Array(items);
    out["cursor"] = json!(seal(app, &scope_key, next));
    out["usageWatermark"] = json!(usage);
    Ok(Entity(out).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positions_are_well_formed_or_refused() {
        assert_eq!(
            position(r#"{"after":3,"at":1700000000}"#),
            Some((3, 1_700_000_000))
        );
        assert_eq!(position(r#"{"after":-1,"at":1700000000}"#), None);
        assert_eq!(position(r#"{"after":3}"#), None);
        assert_eq!(position(r#"{"after":"3","at":1}"#), None);
        assert_eq!(position("nope"), None);
    }

    #[test]
    fn cursors_expire_after_the_window() {
        let now = 1_700_000_000;
        assert!(!expired(now - 60, now));
        assert!(!expired(now - CURSOR_TTL_SECS, now));
        assert!(expired(now - CURSOR_TTL_SECS - 1, now));
        assert!(
            expired(now + 3600, now),
            "a cursor from the future is not trusted"
        );
    }

    #[test]
    fn stream_results_follow_turn_and_run() {
        assert_eq!(result(true, "completed", Some("succeeded")), "live");
        assert_eq!(result(false, "completed", Some("succeeded")), "terminal");
        assert_eq!(result(false, "running", Some("failed")), "interrupted");
        assert_eq!(result(false, "running", Some("running")), "live");
        assert_eq!(result(false, "queued", None), "live");
    }

    #[test]
    fn events_query_is_strict() {
        let q = events_query("").ok().expect("parses");
        assert_eq!((q.limit, q.cursor.is_none()), (100, true));
        for bad in ["limit=0", "limit=201", "cursor=", "after=3"] {
            assert!(events_query(bad).is_err(), "{bad}");
        }
    }
}
