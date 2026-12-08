//! Changing one (session, employee) selection and ending the session's MCP configuration.
use super::read::{self, Loaded, edit_refusal, load, role};
use super::*;
use crate::http::{Entity, RequestId};
use crate::resources::{change::Change, input, scope, uuid_param, write::expected_or_zero};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};

fn refused(status: StatusCode, code: &'static str, detail: &str) -> Problem {
    Problem::Refused(status, code, detail.into())
}

/// Fences every unfenced receipt of older generations (or of every generation when `all`), so no
/// older configuration can authorize anything before a new one is recorded. Backends that never
/// received configuration have nothing to remove; the hosted backend holds it only by reference.
async fn fence(
    tx: &mut Tx,
    sid: &str,
    agent: Option<&str>,
    before: Option<i32>,
) -> Result<u64, Problem> {
    Ok(sqlx::query(
        "UPDATE cowork_session_mcp_backend_receipts SET fenced_at=clock_timestamp()
          WHERE session_id=$1::text::uuid AND fenced_at IS NULL
            AND ($2::text IS NULL OR agent_id=$2::text::uuid)
            AND ($3::int IS NULL OR generation<$3)",
    )
    .bind(sid)
    .bind(agent)
    .bind(before)
    .execute(&mut **tx)
    .await?
    .rows_affected())
}

/// `PUT /v1/cowork-sessions/{session_id}/mcp-selection/{agent_id}` (run.start; the session's
/// owner or a manager). `If-Match` names the selection revision (`"0"` while inherited); the body
/// names the reviewed basis. Refusals, in order: no such session or employee (404), not owner or
/// manager (403), ended (409 `session_mcp_selection_ended`), inactive employee (409), stale
/// revision (412), stale basis (412 `session_mcp_selection_stale`), a tool the employee is not
/// granted (400). The selection, its revision, the fence of older generations and one receipt
/// per backend are committed together.
pub(super) async fn update(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, agent)): Path<(String, String)>,
    req: Request,
) -> Response {
    put(&app, &id, &session, &agent, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn put(
    app: &App,
    id: &RequestId,
    session: &str,
    agent: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.read").await?;
    let sid = uuid_param("sessionId", session)?;
    let agent = uuid_param("agentId", agent)?;
    let expected = expected_or_zero(req.headers())?;
    let update = parse(input::object(&req)?)?;
    // Visibility first: a session or employee the caller cannot see is not found.
    records::session(&mut ctx.tx, &sid, false).await?;
    lock(&mut ctx.tx, &ctx.tenant, &sid).await?;
    let l = load(&mut ctx.tx, &sid, &agent, true).await?;
    let my_role = role(&mut ctx.tx, &ctx.tenant, &sid).await?;
    if !matches!(my_role.as_deref(), Some("owner" | "manager"))
        || !aicos_authz::can(&ctx.role, "run.start")
    {
        return Err(Problem::Forbidden);
    }
    if l.ended.is_some() {
        return Err(refused(
            StatusCode::CONFLICT,
            "session_mcp_selection_ended",
            "The MCP configuration of this session has ended; its tools cannot change.",
        ));
    }
    if let Some(why) = edit_refusal(my_role.as_deref(), &ctx.role, &l) {
        return Err(Problem::LifecycleConflict(why.into()));
    }
    let revision = l.stored.as_ref().map_or(0, |s| s.revision);
    if i64::from(revision) != expected {
        return Err(Problem::PreconditionFailed(
            "This session's tools changed since you reviewed them. Reload and review again.",
            Some(revision),
        ));
    }
    if i64::from(l.agent_version) != update.agent_version
        || i64::from(l.policy_version) != update.policy_version
        || discovery_digest(&l.servers) != update.discovery_digest
    {
        return Err(refused(
            StatusCode::PRECONDITION_FAILED,
            "session_mcp_selection_stale",
            "The employee's grant, the company policy or a server's discovered tools changed since you reviewed this selection. Nothing changed: review it again.",
        ));
    }
    if let Subset::Explicit(tools) = &update.subset {
        let errors: Vec<Value> = tools
            .iter()
            .enumerate()
            .filter(|(_, t)| !l.granted.contains(t))
            .map(|(i, t)| {
                issue(
                    &format!("tools.{i}"),
                    &format!(
                        "{t} is not granted to this employee; a session can only narrow the grant"
                    ),
                )
            })
            .collect();
        if !errors.is_empty() {
            return Err(Problem::InvalidInput(
                "The selection cannot be saved as chosen.",
                Value::Array(errors),
            ));
        }
    }
    if update.subset == l.subset() && l.stored.is_some() {
        let body = read::view(&mut ctx, &sid, &agent, &l).await?;
        ctx.tx.commit().await?;
        return crate::resources::write::response(StatusCode::OK, body);
    }
    let basis = json!({"agentVersion":l.agent_version,"policyVersion":l.policy_version,
                       "discoveryDigest":update.discovery_digest});
    let digest = selection_digest(&update.subset);
    let generation: i32 = if l.stored.is_some() {
        sqlx::query_scalar(
            "UPDATE cowork_session_mcp_selections
                SET mode=$3,tools=$4,revision=revision+1,generation=generation+1,
                    selection_digest=$5,basis=$6::text::jsonb,updated_by=$7::text::uuid,
                    updated_at=now()
              WHERE session_id=$1::text::uuid AND agent_id=$2::text::uuid
              RETURNING generation",
        )
    } else {
        sqlx::query_scalar(
            "INSERT INTO cowork_session_mcp_selections
               (tenant_id,company_id,session_id,agent_id,mode,tools,revision,generation,
                selection_digest,basis,updated_by)
             SELECT s.tenant_id,s.company_id,s.id,$2::text::uuid,$3,$4,1,1,$5,$6::text::jsonb,
                    $7::text::uuid
               FROM cowork_sessions s WHERE s.id=$1::text::uuid
             RETURNING generation",
        )
    }
    .bind(&sid)
    .bind(&agent)
    .bind(update.subset.mode())
    .bind(update.subset.tools())
    .bind(&digest)
    .bind(basis.to_string())
    .bind(&ctx.user)
    .fetch_one(&mut *ctx.tx)
    .await?;
    // Old generations are fenced before the new configuration is recorded.
    fence(&mut ctx.tx, &sid, Some(&agent), Some(generation)).await?;
    let (_, effective) = resolve(&l.facts(&update.subset));
    let receipts = record_receipts(&mut ctx, &sid, &agent, generation, &l, &effective).await?;
    let to_revision = revision + 1;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &sid,
        kind: "cowork_session",
        version: to_revision,
    }
    .record(
        &mut ctx.tx,
        "cowork_session.mcp_selection_changed",
        "CoworkSessionMcpSelectionChanged",
        json!({"agentId":agent,"mode":update.subset.mode(),"tools":update.subset.tools(),
               "fromRevision":revision,"toRevision":to_revision,"generation":generation,
               "selectionDigest":digest,"basis":basis,"receipts":receipts}),
        json!({"sessionId":sid,"agentId":agent,"revision":to_revision,"generation":generation}),
    )
    .await?;
    let fresh = load(&mut ctx.tx, &sid, &agent, false).await?;
    let body = read::view(&mut ctx, &sid, &agent, &fresh).await?;
    ctx.tx.commit().await?;
    crate::resources::write::response(StatusCode::OK, body)
}

/// One receipt per backend for `generation`. The hosted backend reads this committed selection
/// on every invocation, so it is applied and acknowledged by this commit; the harness backend
/// receives nothing.
async fn record_receipts(
    ctx: &mut crate::resources::TenantScope,
    sid: &str,
    agent: &str,
    generation: i32,
    l: &Loaded,
    effective: &[String],
) -> Result<Vec<Value>, Problem> {
    let mut out = Vec::new();
    for b in backends(&l.servers, effective) {
        let digest = config_digest(sid, agent, generation, b.backend, &b.configuration);
        let id: String = sqlx::query_scalar(
            "INSERT INTO cowork_session_mcp_backend_receipts
               (tenant_id,company_id,session_id,agent_id,generation,backend,transport,state,reason,
                configuration,config_digest,acknowledged_at,created_by)
             SELECT s.tenant_id,s.company_id,s.id,$2::text::uuid,$3,$4,$5,$6,$7,$8::text::jsonb,$9,
                    CASE WHEN $6='applied' THEN clock_timestamp() END,$10::text::uuid
               FROM cowork_sessions s WHERE s.id=$1::text::uuid
             RETURNING id::text",
        )
        .bind(sid)
        .bind(agent)
        .bind(generation)
        .bind(b.backend)
        .bind(b.transport)
        .bind(b.state)
        .bind(b.reason)
        .bind(b.configuration.to_string())
        .bind(&digest)
        .bind(&ctx.user)
        .fetch_one(&mut *ctx.tx)
        .await?;
        out.push(json!({"receiptId":id,"backend":b.backend,"state":b.state,"configDigest":digest}));
    }
    Ok(out)
}

/// `POST /v1/cowork-sessions/{session_id}/mcp-cleanup` (run.start; the session's owner or a
/// manager): ends the session's MCP configuration. Under the session's advisory lock, the end is
/// recorded and every receipt is fenced, so the next MCP invocation of any run of the session is
/// denied (new effects stop at once). Backends configured only by reference have no remote
/// configuration to remove (`none`); external backends never received any. Replays return the
/// first end's receipt (200).
pub(super) async fn end(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    req: Request,
) -> Response {
    finish(&app, &id, &session, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn finish(
    app: &App,
    id: &RequestId,
    session: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.read").await?;
    let sid = uuid_param("sessionId", session)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    input::check_keys(obj, &[], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    records::session(&mut ctx.tx, &sid, false).await?;
    let my_role = role(&mut ctx.tx, &ctx.tenant, &sid).await?;
    if !matches!(my_role.as_deref(), Some("owner" | "manager"))
        || !aicos_authz::can(&ctx.role, "run.start")
    {
        return Err(Problem::Forbidden);
    }
    lock(&mut ctx.tx, &ctx.tenant, &sid).await?;
    let inserted = sqlx::query(
        "INSERT INTO cowork_session_mcp_ends (tenant_id,company_id,session_id,ended_by)
         SELECT s.tenant_id,s.company_id,s.id,$2::text::uuid FROM cowork_sessions s
          WHERE s.id=$1::text::uuid
         ON CONFLICT (tenant_id,session_id) DO NOTHING",
    )
    .bind(&sid)
    .bind(&ctx.user)
    .execute(&mut *ctx.tx)
    .await?
    .rows_affected();
    if inserted == 0 {
        let body = read::receipt(&mut ctx.tx, &sid).await?;
        ctx.tx.commit().await?;
        return Ok(Entity(body).into_response());
    }
    let fenced = fence(&mut ctx.tx, &sid, None, None).await?;
    let body = read::receipt(&mut ctx.tx, &sid).await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &sid,
        kind: "cowork_session",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "cowork_session.mcp_ended",
        "CoworkSessionMcpEnded",
        json!({"fencedReceipts":fenced,"items":body["items"]}),
        json!({"sessionId":sid,"endedAt":body["endedAt"]}),
    )
    .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(body)).into_response())
}
