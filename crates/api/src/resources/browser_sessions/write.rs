//! The person's controls of their own browser sessions (`run.start`; an auditor changes nothing).
//!
//! - `POST /v1/agent-runs/{run_id}/browser-sessions` `{toolSeq, citationRef}`: open a session for a
//!   citation the run's search receipt recorded (201; while one is open for the same citation the
//!   same session is returned, 200). Refused with `browser_isolation_unavailable` when the
//!   deployment runs no isolated browser; nothing is recorded then.
//! - `POST /v1/browser-sessions/{id}/navigation` `{url}`, `/control` `{holder}`, `/stop` `{}`,
//!   `/clear` `{confirm:"clear"}`: each needs `If-Match` with the session version (428/412).
//!   Stop and clear revoke agent control before they take effect; clear advances the generation.
use super::{
    AGENT_DEFAULT, COMMANDS_MAX, TenantScope, denied, enabled, inactive, input, scope, session,
    unavailable, uuid_param,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{change::Change, web_retrieval::read::retrievals, write::expected},
    tenants::issue,
};
use aicos_render::browser::{self, Policy, State as Lifecycle};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};

fn required_int(
    obj: &Map<String, Value>,
    field: &str,
    min: i32,
    max: i32,
    errors: &mut Vec<Value>,
) -> i32 {
    if obj.get(field).is_none() {
        errors.push(issue(
            field,
            "Invalid input: expected number, received undefined",
        ));
        return 0;
    }
    input::bounded_integer(obj, field, 0, min, max, errors)
}

fn audit<'a>(
    tenant: &'a str,
    user: &'a str,
    id: &'a RequestId,
    key: &'a str,
    version: i32,
) -> Change<'a> {
    Change {
        tenant,
        user,
        id,
        key,
        kind: "browser_session",
        version,
    }
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    req: Request,
) -> Response {
    create_inner(&app, &id, &run, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn create_inner(
    app: &App,
    id: &RequestId,
    run: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let run = uuid_param("runId", run)?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let tool_seq = required_int(body, "toolSeq", 1, i32::MAX, &mut errors);
    let citation = required_int(body, "citationRef", 1, 999, &mut errors);
    input::check_keys(body, &["toolSeq", "citationRef"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    // Slice 13's own read model: the run must be visible and the receipt must carry the citation.
    let (_, items) = retrievals(&mut ctx, &run).await?;
    let item = items
        .iter()
        .find(|i| i["toolSeq"] == tool_seq && i["state"] == "succeeded")
        .ok_or(Problem::Missing)?;
    let cited = item["citations"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|c| c["ref"] == citation)
        .ok_or(Problem::Missing)?;
    if !enabled() {
        return Err(unavailable());
    }
    let target = browser::parse_target(cited["url"].as_str().unwrap_or(""))
        .map_err(|d| denied(d.code()))?;
    let (state, reason) = if target.literal == Some(false) {
        (
            Lifecycle::DestinationDenied,
            Some("The citation's address is not a public address (address_not_public); nothing was opened."),
        )
    } else {
        (Lifecycle::Requested, None)
    };
    // A request no worker took in time no longer holds the open slot.
    sqlx::query("UPDATE browser_sessions SET state='worker_lost', state_reason='No isolated worker claimed the session in time.', version=version+1
          WHERE run_id=$1::text::uuid AND tool_seq=$2 AND citation_ref=$3 AND state='requested'
            AND created_at <= now() - browser_session_claim_window() AND state IN ('requested','active','stopping')")
    .bind(&run)
    .bind(tool_seq)
    .bind(citation)
    .execute(&mut *ctx.tx)
    .await?;
    let existing: Option<String> = sqlx::query_scalar("SELECT id::text FROM browser_sessions
          WHERE run_id=$1::text::uuid AND tool_seq=$2 AND citation_ref=$3
            AND (state IN ('requested','active','stopping') OR (state='destination_denied' AND $4))
          ORDER BY created_at DESC LIMIT 1")
    .bind(&run)
    .bind(tool_seq)
    .bind(citation)
    .bind(state == Lifecycle::DestinationDenied)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some(key) = existing {
        let dto = session(&mut ctx.tx, &ctx.role, &key).await?;
        ctx.tx.commit().await?;
        return Ok((StatusCode::OK, Entity(dto)).into_response());
    }
    let receipt = &item;
    let inserted: Option<String> = sqlx::query_scalar("INSERT INTO browser_sessions (tenant_id, company_id, project_id, run_id, owner_user_id,
            tool_seq, event_seq, citation_ref, citation_rank, citation_title, source_origin,
            source_path, query, retrieved_at, response_sha256, broker_receipt_id, connector,
            approved_origins, state, state_reason)
         SELECT r.tenant_id, r.company_id, r.project_id, r.id, $2::text::uuid, $3, $4, $5, $6, $7,
                $8, $9, $10, $11::timestamptz, $12, $13::text::uuid, $14, ARRAY[$8], $15, $16
           FROM agent_runs r WHERE r.id=$1::text::uuid
         ON CONFLICT (tenant_id, owner_user_id, run_id, tool_seq, citation_ref)
           WHERE state IN ('requested','active','stopping') DO NOTHING
         RETURNING id::text")
    .bind(&run)
    .bind(&ctx.user)
    .bind(tool_seq)
    .bind(receipt["eventSeq"].as_i64().unwrap_or(0) as i32)
    .bind(citation)
    .bind(cited["rank"].as_i64().map(|n| n as i32))
    .bind(cited["title"].as_str().unwrap_or("").chars().take(300).collect::<String>())
    .bind(&target.origin)
    .bind(&target.path)
    .bind(receipt["query"].as_str())
    .bind(receipt["retrievedAt"].as_str())
    .bind(receipt["responseSha256"].as_str())
    .bind(receipt["brokerReceiptId"].as_str())
    .bind(receipt["connector"].as_str())
    .bind(state.as_str())
    .bind(reason)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some(key) = inserted else {
        // A concurrent open of the same citation won; return it.
        let key: String = sqlx::query_scalar("SELECT id::text FROM browser_sessions WHERE run_id=$1::text::uuid AND tool_seq=$2
               AND citation_ref=$3 AND state IN ('requested','active','stopping')")
        .bind(&run)
        .bind(tool_seq)
        .bind(citation)
        .fetch_one(&mut *ctx.tx)
        .await?;
        let dto = session(&mut ctx.tx, &ctx.role, &key).await?;
        ctx.tx.commit().await?;
        return Ok((StatusCode::OK, Entity(dto)).into_response());
    };
    audit(&ctx.tenant.clone(), &ctx.user.clone(), id, &key, 1)
        .record(
            &mut ctx.tx,
            "browser_session.requested",
            "BrowserSessionRequested",
            json!({"runId":run,"toolSeq":tool_seq,"citationRef":citation,"origin":target.origin,"state":state.as_str()}),
            json!({"sessionId":key,"runId":run,"toolSeq":tool_seq,"citationRef":citation}),
        )
        .await?;
    let dto = session(&mut ctx.tx, &ctx.role, &key).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}

/// The session locked for a change at the version the caller read: its DTO.
async fn locked(ctx: &mut TenantScope, key: &str, wanted: i64) -> Result<Value, Problem> {
    let version: i32 = sqlx::query_scalar(
        "SELECT version FROM browser_sessions WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(key)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let dto = super::session(&mut ctx.tx, &ctx.role, key).await?;
    // The session's run must still be visible to the caller.
    sqlx::query("SELECT 1 FROM agent_runs WHERE id=$1::text::uuid")
        .bind(dto["runId"].as_str())
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    if wanted != i64::from(version) {
        return Err(Problem::PreconditionFailed(
            "If-Match does not match the session's current version.",
            Some(version),
        ));
    }
    Ok(dto)
}

fn state_of(dto: &Value) -> Result<Lifecycle, Problem> {
    dto["state"]
        .as_str()
        .and_then(Lifecycle::parse)
        .ok_or(Problem::Internal)
}

/// Settle every queued navigation (their addresses are erased).
async fn supersede(ctx: &mut TenantScope, key: &str, actor: Option<&str>) -> Result<(), Problem> {
    sqlx::query(
        "UPDATE browser_session_commands SET state='superseded', target_url=NULL, settled_at=clock_timestamp()
          WHERE session_id=$1::text::uuid AND state='queued' AND ($2::text IS NULL OR actor=$2)",
    )
    .bind(key)
    .bind(actor)
    .execute(&mut *ctx.tx)
    .await?;
    Ok(())
}

/// Return control to the person (a new revision with `reason`), if the employee holds it.
async fn revoke_agent(ctx: &mut TenantScope, key: &str, dto: &Value, reason: &str) -> Result<bool, Problem> {
    if dto["control"]["holder"] != "agent" {
        return Ok(false);
    }
    sqlx::query(
        "INSERT INTO browser_session_controls (tenant_id, company_id, session_id, revision, holder, reason, changed_by)
         SELECT s.tenant_id, s.company_id, s.id, s.control_revision + 1, 'person', $2, $3::text::uuid
           FROM browser_sessions s WHERE s.id=$1::text::uuid",
    )
    .bind(key)
    .bind(reason)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE browser_sessions SET control_holder='person', control_revision=control_revision+1,
                control_agent_id=NULL, control_expires_at=NULL, version=version+1
          WHERE id=$1::text::uuid",
    )
    .bind(key)
    .execute(&mut *ctx.tx)
    .await?;
    supersede(ctx, key, Some("agent")).await?;
    Ok(true)
}

async fn finish(
    mut ctx: TenantScope,
    id: &RequestId,
    key: &str,
    action: &str,
    event: &str,
    metadata: Value,
) -> Result<Response, Problem> {
    let version: i32 = sqlx::query_scalar("SELECT version FROM browser_sessions WHERE id=$1::text::uuid")
        .bind(key)
        .fetch_one(&mut *ctx.tx)
        .await?;
    audit(&ctx.tenant.clone(), &ctx.user.clone(), id, key, version)
        .record(&mut ctx.tx, action, event, metadata, json!({"sessionId":key}))
        .await?;
    let dto = session(&mut ctx.tx, &ctx.role, key).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::OK, Entity(dto)).into_response())
}

pub(super) async fn navigate(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    navigate_inner(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn navigate_inner(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let key = uuid_param("sessionId", key)?;
    let wanted = expected(req.headers())?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let url = input::text(body.get("url"), "url", 1, browser::URL_MAX, &mut errors)
        .unwrap_or_default()
        .to_owned();
    input::check_keys(body, &["url"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let dto = locked(&mut ctx, &key, wanted).await?;
    let state = state_of(&dto)?;
    if state != Lifecycle::Active {
        return Err(inactive(state.as_str()));
    }
    if dto["control"]["holder"] != "person" {
        return Err(Problem::CodedConflict(
            "browser_control_required",
            "The employee holds control of this session. Take control back before navigating. Nothing was sent.".into(),
            None,
        ));
    }
    let target = browser::parse_target(&url).map_err(|d| denied(d.code()))?;
    let origins: Vec<String> = dto["approvedOrigins"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|o| o.as_str().map(str::to_owned))
        .collect();
    Policy::new(origins)
        .admit(&target)
        .map_err(|d| denied(d.code()))?;
    let next: i32 = sqlx::query_scalar(
        "SELECT coalesce(max(seq),0)+1 FROM browser_session_commands WHERE session_id=$1::text::uuid",
    )
    .bind(&key)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if next > COMMANDS_MAX {
        return Err(Problem::CodedConflict(
            "browser_navigation_limit",
            "This session has reached its navigation limit. Stop it and open the citation again."
                .into(),
            None,
        ));
    }
    sqlx::query(
        "INSERT INTO browser_session_commands (tenant_id, company_id, session_id, seq, generation,
            control_revision, actor, requested_by, target_origin, target_path, target_url)
         SELECT s.tenant_id, s.company_id, s.id, $2, s.generation, s.control_revision, 'person',
                $3::text::uuid, $4, $5, $6
           FROM browser_sessions s WHERE s.id=$1::text::uuid",
    )
    .bind(&key)
    .bind(next)
    .bind(&ctx.user)
    .bind(&target.origin)
    .bind(&target.path)
    .bind(&target.url)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query("UPDATE browser_sessions SET version=version+1 WHERE id=$1::text::uuid")
        .bind(&key)
        .execute(&mut *ctx.tx)
        .await?;
    finish(
        ctx,
        id,
        &key,
        "browser_session.navigation_requested",
        "BrowserSessionNavigationRequested",
        json!({"seq":next,"origin":target.origin}),
    )
    .await
}

pub(super) async fn control(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    control_inner(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn control_inner(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let key = uuid_param("sessionId", key)?;
    let wanted = expected(req.headers())?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    input::choice("holder", body.get("holder"), &["agent", "person"], &mut errors);
    let agent = body.get("holder").and_then(Value::as_str) == Some("agent");
    let seconds = input::bounded_integer(body, "durationSeconds", AGENT_DEFAULT, 60, 1800, &mut errors);
    input::check_keys(
        body,
        if agent { &["holder", "durationSeconds"][..] } else { &["holder"][..] },
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let dto = locked(&mut ctx, &key, wanted).await?;
    let state = state_of(&dto)?;
    if !agent {
        // Taking control back is always allowed; it is a no-op when the person already holds it.
        let changed = revoke_agent(&mut ctx, &key, &dto, "revoked").await?;
        if !changed {
            ctx.tx.commit().await?;
            return Ok((StatusCode::OK, Entity(dto)).into_response());
        }
        return finish(
            ctx,
            id,
            &key,
            "browser_session.control_revoked",
            "BrowserSessionControlRevoked",
            json!({"holder":"person"}),
        )
        .await;
    }
    if state != Lifecycle::Active {
        return Err(inactive(state.as_str()));
    }
    sqlx::query(
        "INSERT INTO browser_session_controls (tenant_id, company_id, session_id, revision, holder,
            agent_id, expires_at, reason, changed_by)
         SELECT s.tenant_id, s.company_id, s.id, s.control_revision + 1, 'agent', r.agent_id,
                now() + make_interval(secs => $2), 'granted', $3::text::uuid
           FROM browser_sessions s JOIN agent_runs r ON r.tenant_id=s.tenant_id AND r.id=s.run_id
          WHERE s.id=$1::text::uuid",
    )
    .bind(&key)
    .bind(f64::from(seconds))
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE browser_sessions s SET control_holder='agent', control_revision=s.control_revision+1,
                control_agent_id=c.agent_id, control_expires_at=c.expires_at, version=s.version+1
           FROM browser_session_controls c
          WHERE s.id=$1::text::uuid AND c.tenant_id=s.tenant_id AND c.session_id=s.id
            AND c.revision=s.control_revision+1",
    )
    .bind(&key)
    .execute(&mut *ctx.tx)
    .await?;
    supersede(&mut ctx, &key, Some("person")).await?;
    finish(
        ctx,
        id,
        &key,
        "browser_session.control_granted",
        "BrowserSessionControlGranted",
        json!({"holder":"agent","durationSeconds":seconds}),
    )
    .await
}

pub(super) async fn stop(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    stop_inner(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn stop_inner(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let key = uuid_param("sessionId", key)?;
    let wanted = expected(req.headers())?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    input::check_keys(body, &[], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let dto = locked(&mut ctx, &key, wanted).await?;
    let state = state_of(&dto)?;
    if !state.stoppable() {
        return Err(inactive(state.as_str()));
    }
    revoke_agent(&mut ctx, &key, &dto, "stopped").await?;
    supersede(&mut ctx, &key, None).await?;
    // A request no worker took has no process: it is stopped at once.
    let started = !dto["runtime"]["identity"].is_null();
    sqlx::query(
        "INSERT INTO browser_session_receipts (tenant_id, company_id, session_id, kind, generation,
            requested_by, disposition, confirmed_at)
         SELECT s.tenant_id, s.company_id, s.id, 'stop', s.generation, $2::text::uuid,
                CASE WHEN $3 THEN 'pending' ELSE 'not_started' END,
                CASE WHEN $3 THEN NULL ELSE clock_timestamp() END
           FROM browser_sessions s WHERE s.id=$1::text::uuid",
    )
    .bind(&key)
    .bind(&ctx.user)
    .bind(started)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE browser_sessions SET state=CASE WHEN $2 THEN 'stopping' ELSE 'stopped' END,
                state_reason='Stopped by its person.', version=version+1
          WHERE id=$1::text::uuid",
    )
    .bind(&key)
    .bind(started)
    .execute(&mut *ctx.tx)
    .await?;
    finish(
        ctx,
        id,
        &key,
        "browser_session.stop_requested",
        "BrowserSessionStopRequested",
        json!({"started":started}),
    )
    .await
}

pub(super) async fn clear(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    clear_inner(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn clear_inner(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.start").await?;
    let key = uuid_param("sessionId", key)?;
    let wanted = expected(req.headers())?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    if body.get("confirm").and_then(Value::as_str) != Some("clear") {
        errors.push(issue("confirm", "Invalid input: expected \"clear\""));
    }
    input::check_keys(body, &["confirm"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let dto = locked(&mut ctx, &key, wanted).await?;
    let state = state_of(&dto)?;
    if !state.clearable() {
        return Err(inactive(state.as_str()));
    }
    revoke_agent(&mut ctx, &key, &dto, "cleared").await?;
    supersede(&mut ctx, &key, None).await?;
    // Never claimed: no profile exists, so there is nothing to dispose of.
    let started = !dto["runtime"]["identity"].is_null();
    sqlx::query(
        "UPDATE browser_sessions SET state=CASE WHEN $2 THEN 'clearing' ELSE 'cleared' END,
                state_reason='Cleared by its person.', generation=generation+1,
                lease_token_sha256=NULL, lease_expires_at=NULL, version=version+1
          WHERE id=$1::text::uuid",
    )
    .bind(&key)
    .bind(started)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "INSERT INTO browser_session_receipts (tenant_id, company_id, session_id, kind, generation,
            requested_by, disposition, profile_disposed, confirmed_at)
         SELECT s.tenant_id, s.company_id, s.id, 'clear', s.generation, $2::text::uuid,
                CASE WHEN $3 THEN 'pending' ELSE 'nothing_to_clear' END,
                CASE WHEN $3 THEN NULL ELSE true END,
                CASE WHEN $3 THEN NULL ELSE clock_timestamp() END
           FROM browser_sessions s WHERE s.id=$1::text::uuid",
    )
    .bind(&key)
    .bind(&ctx.user)
    .bind(started)
    .execute(&mut *ctx.tx)
    .await?;
    finish(
        ctx,
        id,
        &key,
        "browser_session.clear_requested",
        "BrowserSessionClearRequested",
        json!({"started":started}),
    )
    .await
}
