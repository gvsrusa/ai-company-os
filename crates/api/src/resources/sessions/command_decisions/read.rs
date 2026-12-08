//! `GET /v1/cowork-sessions/{session_id}/turns/{turn_id}/decisions`: the turn's questions,
//! invocation decisions and commands as they stand, for a reload or a refresh after a stream
//! `activity` event. Statuses are derived from the stored records only.
use super::super::records::{self, iso, parse};
use crate::resources::{Tx, input, query, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
};
use axum::{
    extract::{Extension, Path, RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::sync::LazyLock;

/// Items of each kind returned per turn (oldest first).
const ITEMS_MAX: i64 = 200;

const ANCHOR: &str = "(SELECT e.sequence FROM cowork_session_turn_events e
     WHERE e.tenant_id={t}.tenant_id AND e.turn_id={t}.turn_id AND e.source_event_id='decision:'||{t}.id)";

static REQUESTS: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT json_build_object('id',r.id,'kind',r.kind,'runId',r.run_id,'anchorSequence',{anchor},
            'requestDigest',r.request_digest,'createdAt',{c},'expiresAt',{x},
            'status',CASE WHEN p.request_id IS NOT NULL THEN p.disposition
                          WHEN t.state NOT IN ('queued','running') THEN 'closed'
                          WHEN r.expires_at <= clock_timestamp() THEN 'expired' ELSE 'pending' END,
            'response',CASE WHEN p.request_id IS NULL THEN NULL ELSE json_build_object(
                'actorId',p.actor_id,'disposition',p.disposition,'answer',p.answer,'decidedAt',{d}) END,
            'prompt',r.prompt,'mode',r.mode,'options',r.options,'minSelections',r.min_selections,
            'maxSelections',r.max_selections,'maxLength',r.max_length,
            'toolSeq',r.tool_seq,'tool',r.tool,'argumentsRedacted',r.arguments_redacted,
            'argumentsDigest',r.arguments_digest,'toolRevision',r.tool_revision,
            'destination',r.destination,'scope',r.scope,
            'consequences',CASE WHEN r.kind='invocation' THEN json_build_object(
                'allow',r.consequence_allow,'deny',r.consequence_deny) END,
            'authorityRevision',r.authority_revision,
            'usedAt',{u})::text
           FROM cowork_turn_decision_requests r
           JOIN cowork_session_turns t ON t.tenant_id=r.tenant_id AND t.id=r.turn_id
           LEFT JOIN cowork_turn_decision_responses p ON p.tenant_id=r.tenant_id AND p.request_id=r.id
           LEFT JOIN cowork_turn_invocation_uses s ON s.tenant_id=r.tenant_id AND s.request_id=r.id
          WHERE r.session_id=$1::text::uuid AND r.turn_id=$2::text::uuid
          ORDER BY r.created_at, r.id LIMIT $3",
        anchor = ANCHOR.replace("{t}", "r"),
        c = iso!("r.created_at"),
        x = iso!("r.expires_at"),
        d = iso!("p.created_at"),
        u = iso!("s.used_at"),
    )
});

static COMMANDS: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT json_build_object('id',c.id,'runId',c.run_id,'anchorSequence',{anchor},
            'instanceId',c.instance_id,'generation',c.generation,'name',c.name,
            'stopSupported',c.stop_supported,'startedAt',{c},
            'ending',(SELECT x.kind FROM cowork_turn_command_receipts x WHERE x.tenant_id=c.tenant_id
                       AND x.command_id=c.id AND x.kind IN ('terminated','already_terminal','exited')),
            'stopRequest',(SELECT json_build_object('actorId',s.actor_id,'requestedAt',{s})
                             FROM cowork_turn_command_stops s
                            WHERE s.tenant_id=c.tenant_id AND s.command_id=c.id),
            'receipts',coalesce((SELECT json_agg(json_build_object('kind',x.kind,'exitCode',x.exit_code,
                'detail',x.detail,'at',{xa}) ORDER BY x.created_at, x.id)
                FROM cowork_turn_command_receipts x WHERE x.tenant_id=c.tenant_id AND x.command_id=c.id),
                '[]'::json))::text
           FROM cowork_turn_commands c
          WHERE c.session_id=$1::text::uuid AND c.turn_id=$2::text::uuid
          ORDER BY c.created_at, c.id LIMIT $3",
        anchor = ANCHOR.replace("{t}", "c"),
        c = iso!("c.created_at"),
        s = iso!("s.created_at"),
        xa = iso!("x.created_at"),
    )
});

/// The stop status of a command from its stored stop request and receipts: only a `terminated`
/// receipt says it was stopped; a request alone stays `requested`.
pub(super) fn stop_status(
    stop_supported: bool,
    requested: bool,
    receipts: &[Value],
) -> &'static str {
    let has = |k: &str| receipts.iter().any(|r| r["kind"] == k);
    if !requested {
        return if stop_supported {
            "none"
        } else {
            "unsupported"
        };
    }
    if has("terminated") {
        "terminated"
    } else if has("already_terminal") {
        "already_terminal"
    } else if has("unknown") {
        "unknown"
    } else if has("acknowledged") {
        "acknowledged"
    } else {
        "requested"
    }
}

/// Drops the fields of the other kind and `null`s it does not use.
fn shape_request(mut v: Value) -> Value {
    let Some(m) = v.as_object_mut() else {
        return v;
    };
    let question = m.get("kind").and_then(Value::as_str) == Some("question");
    let drop: &[&str] = if question {
        &[
            "toolSeq",
            "tool",
            "argumentsRedacted",
            "argumentsDigest",
            "toolRevision",
            "destination",
            "scope",
            "consequences",
            "authorityRevision",
            "usedAt",
        ]
    } else {
        &[
            "prompt",
            "mode",
            "options",
            "minSelections",
            "maxSelections",
            "maxLength",
        ]
    };
    for k in drop {
        m.remove(*k);
    }
    v
}

/// The turn's decisions as `caller` sees them; `can_decide` already combines role and authority.
pub(super) async fn snapshot(
    tx: &mut Tx,
    sid: &str,
    tid: &str,
    can_decide: bool,
) -> Result<Value, Problem> {
    let (run, state): (String, String) = sqlx::query_as(
        "SELECT run_id::text,state FROM cowork_session_turns WHERE session_id=$1::text::uuid AND id=$2::text::uuid",
    )
    .bind(sid)
    .bind(tid)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    let live = state == "queued" || state == "running";
    let raw: Vec<String> = sqlx::query_scalar(REQUESTS.as_str())
        .bind(sid)
        .bind(tid)
        .bind(ITEMS_MAX)
        .fetch_all(&mut **tx)
        .await?;
    let (mut questions, mut invocations) = (vec![], vec![]);
    for r in raw {
        let mut v = shape_request(parse(&r)?);
        v["canDecide"] = json!(can_decide && v["status"] == "pending");
        if v["kind"] == "question" {
            questions.push(v);
        } else {
            invocations.push(v);
        }
    }
    let raw: Vec<String> = sqlx::query_scalar(COMMANDS.as_str())
        .bind(sid)
        .bind(tid)
        .bind(ITEMS_MAX)
        .fetch_all(&mut **tx)
        .await?;
    let mut commands = vec![];
    for r in raw {
        let mut v = parse(&r)?;
        let receipts = v["receipts"].as_array().cloned().unwrap_or_default();
        let supported = v["stopSupported"] == true;
        let requested = !v["stopRequest"].is_null();
        let status = stop_status(supported, requested, &receipts);
        let running = v["ending"].is_null();
        v["state"] = json!(if running { "running" } else { "ended" });
        v["stopStatus"] = json!(status);
        v["canStop"] = json!(can_decide && live && running && supported && !requested);
        commands.push(v);
    }
    Ok(json!({
        "sessionId": sid,
        "turnId": tid,
        "runId": run,
        "turnState": state,
        "canDecide": can_decide,
        "questions": questions,
        "invocations": invocations,
        "commands": commands,
    }))
}

/// Whether the caller can decide on the turn: `approval.decide` and decision authority.
pub(super) async fn decider(
    tx: &mut Tx,
    role: &str,
    tenant: &str,
    tid: &str,
) -> Result<bool, Problem> {
    if !aicos_authz::can(role, "approval.decide") {
        return Ok(false);
    }
    Ok(
        sqlx::query_scalar("SELECT auth.cowork_turn_decider($1::text::uuid,$2::text::uuid)")
            .bind(tenant)
            .bind(tid)
            .fetch_one(&mut **tx)
            .await?,
    )
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, turn)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let sid = uuid_param("sessionId", &session)?;
        let tid = uuid_param("turnId", &turn)?;
        let fields = query::fields(raw.as_deref().unwrap_or(""));
        let mut errors = Vec::new();
        input::check_keys(&fields, &[], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        records::session(&mut ctx.tx, &sid, false).await?;
        let can = decider(&mut ctx.tx, &ctx.role, &ctx.tenant, &tid).await?;
        let out = snapshot(&mut ctx.tx, &sid, &tid, can).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(out).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stop_request_alone_never_reads_as_stopped() {
        let r = |k: &str| json!({"kind": k});
        assert_eq!(stop_status(false, false, &[]), "unsupported");
        assert_eq!(stop_status(true, false, &[]), "none");
        assert_eq!(stop_status(true, true, &[]), "requested");
        assert_eq!(
            stop_status(true, true, &[r("acknowledged")]),
            "acknowledged"
        );
        assert_eq!(
            stop_status(true, true, &[r("acknowledged"), r("unknown")]),
            "unknown"
        );
        assert_eq!(
            stop_status(true, true, &[r("acknowledged"), r("terminated")]),
            "terminated"
        );
        assert_eq!(
            stop_status(true, true, &[r("already_terminal")]),
            "already_terminal"
        );
        assert_eq!(stop_status(true, true, &[r("exited")]), "requested");
    }

    #[test]
    fn requests_keep_only_their_kind() {
        let q = shape_request(json!({"kind":"question","prompt":"p","tool":null,"usedAt":null}));
        assert!(q.get("tool").is_none() && q.get("usedAt").is_none() && q["prompt"] == "p");
        let i = shape_request(json!({"kind":"invocation","prompt":null,"tool":"t"}));
        assert!(i.get("prompt").is_none() && i["tool"] == "t");
    }
}
