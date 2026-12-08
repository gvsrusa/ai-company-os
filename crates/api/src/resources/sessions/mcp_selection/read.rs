//! The effective tools of one (session, employee), its selection and per-backend status; and the
//! session's MCP cleanup receipt.
use super::*;
use crate::http::{Entity, RequestId};
use crate::resources::sessions::turns::TurnIdentity;
use crate::resources::{TenantScope, scope, uuid_param};
use axum::{
    extract::{Extension, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};

macro_rules! iso {
    ($col:expr) => {
        concat!(
            "to_char(",
            $col,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}

/// The caller's role on the session (`owner`, `manager`, `participant`), or none.
pub(super) async fn role(tx: &mut Tx, tenant: &str, sid: &str) -> Result<Option<String>, Problem> {
    Ok(
        sqlx::query_scalar("SELECT auth.cowork_session_role($1::text::uuid,$2::text::uuid)")
            .bind(tenant)
            .bind(sid)
            .fetch_one(&mut **tx)
            .await?,
    )
}

/// The stored selection of one (session, employee).
pub(super) struct Stored {
    pub subset: Subset,
    pub revision: i32,
    pub generation: i32,
    pub updated_at: String,
    pub updated_by: String,
}

/// Everything a read or a change of one (session, employee) is decided on.
pub(super) struct Loaded {
    pub company: String,
    pub agent_name: String,
    pub agent_status: String,
    pub agent_version: i32,
    pub granted: Vec<String>,
    pub policy_version: i32,
    pub policy: Vec<String>,
    pub servers: Vec<Server>,
    pub stored: Option<Stored>,
    pub ended: Option<(String, String)>,
}

impl Loaded {
    pub(super) fn subset(&self) -> Subset {
        self.stored
            .as_ref()
            .map(|s| s.subset.clone())
            .unwrap_or(Subset::Inherited)
    }
    pub(super) fn facts<'a>(&'a self, subset: &'a Subset) -> Facts<'a> {
        Facts {
            servers: &self.servers,
            policy: &self.policy,
            granted: &self.granted,
            subset,
            ended: self.ended.is_some(),
        }
    }
}

/// Loads the employee (of the session's company: anything else is not found), the policy, the
/// company's MCP servers, the stored selection and the end. `lock` takes the selection row and
/// the employee for update/share (the session advisory lock is taken by the caller).
pub(super) async fn load(
    tx: &mut Tx,
    sid: &str,
    agent: &str,
    lock: bool,
) -> Result<Loaded, Problem> {
    let s = records::session(tx, sid, false).await?;
    let a: Option<(String, String, i32, Vec<String>)> = sqlx::query_as(if lock {
        "SELECT name,status,version,allowed_tools FROM agents
          WHERE id=$1::text::uuid AND company_id=$2::text::uuid FOR SHARE"
    } else {
        "SELECT name,status,version,allowed_tools FROM agents
          WHERE id=$1::text::uuid AND company_id=$2::text::uuid"
    })
    .bind(agent)
    .bind(&s.company)
    .fetch_optional(&mut **tx)
    .await?;
    let (agent_name, agent_status, agent_version, allowed) = a.ok_or(Problem::Missing)?;
    let policy: Option<(i32, Vec<String>)> = sqlx::query_as(if lock {
        "SELECT version,allowed_tools FROM execution_policies WHERE company_id=$1::text::uuid FOR SHARE"
    } else {
        "SELECT version,allowed_tools FROM execution_policies WHERE company_id=$1::text::uuid"
    })
    .bind(&s.company)
    .fetch_optional(&mut **tx)
    .await?;
    let (policy_version, policy) = policy.unwrap_or((0, Vec::new()));
    let rows: Vec<(
        String,
        String,
        String,
        String,
        String,
        Vec<String>,
        Option<String>,
    )> = sqlx::query_as(
        "SELECT id::text,alias,display_name,status,discovered_tools::text,read_only_tools,
                    credential_ref
               FROM connections
              WHERE company_id=$1::text::uuid AND provider='mcp' AND alias IS NOT NULL
              ORDER BY alias,id LIMIT $2",
    )
    .bind(&s.company)
    .bind(SERVERS_MAX)
    .fetch_all(&mut **tx)
    .await?;
    let mut servers = Vec::with_capacity(rows.len());
    for (id, alias, display_name, status, tools, read_only, credential_ref) in rows {
        let list: Vec<Value> = serde_json::from_str(&tools).map_err(|_| Problem::Internal)?;
        servers.push(Server {
            id,
            alias,
            display_name,
            status,
            discovered: list
                .iter()
                .filter_map(|t| {
                    Some((
                        t["name"].as_str()?.to_owned(),
                        t["description"].as_str().unwrap_or("").to_owned(),
                    ))
                })
                .collect(),
            read_only,
            credential_ref: credential_ref.filter(|r| !r.is_empty()),
        });
    }
    let stored: Option<(String, Vec<String>, i32, i32, String, String)> = sqlx::query_as(if lock {
        concat!(
            "SELECT mode,tools,revision,generation,",
            iso!("updated_at"),
            ",updated_by::text FROM cowork_session_mcp_selections
              WHERE session_id=$1::text::uuid AND agent_id=$2::text::uuid FOR UPDATE"
        )
    } else {
        concat!(
            "SELECT mode,tools,revision,generation,",
            iso!("updated_at"),
            ",updated_by::text FROM cowork_session_mcp_selections
              WHERE session_id=$1::text::uuid AND agent_id=$2::text::uuid"
        )
    })
    .bind(sid)
    .bind(agent)
    .fetch_optional(&mut **tx)
    .await?;
    let ended: Option<(String, String)> = sqlx::query_as(concat!(
        "SELECT ",
        iso!("ended_at"),
        ",ended_by::text FROM cowork_session_mcp_ends WHERE session_id=$1::text::uuid"
    ))
    .bind(sid)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(Loaded {
        company: s.company,
        agent_name,
        agent_status,
        agent_version,
        granted: allowed
            .into_iter()
            .filter(|t| t.starts_with("mcp:"))
            .collect(),
        policy_version,
        policy,
        servers,
        stored: stored.map(
            |(mode, tools, revision, generation, updated_at, updated_by)| Stored {
                subset: if mode == "explicit" {
                    Subset::Explicit(tools)
                } else {
                    Subset::Inherited
                },
                revision,
                generation,
                updated_at,
                updated_by,
            },
        ),
        ended,
    })
}

/// Why the caller cannot change this selection now, if they cannot.
pub(super) fn edit_refusal(role: Option<&str>, org_role: &str, l: &Loaded) -> Option<&'static str> {
    if l.ended.is_some() {
        Some("The MCP configuration of this session has ended; its tools cannot change.")
    } else if !matches!(role, Some("owner" | "manager")) {
        Some("Only the session's owner or a manager can change its tools.")
    } else if !aicos_authz::can(org_role, "run.start") {
        Some(
            "Changing a session's tools needs an owner, admin or member role in this organization.",
        )
    } else if l.agent_status != "active" {
        Some("This AI employee is not active.")
    } else {
        None
    }
}

/// The per-backend status now: the stored receipt of the current generation when there is one
/// (explicit selection), otherwise what the inherited selection is resolved to per invocation.
async fn backend_status(
    tx: &mut Tx,
    sid: &str,
    agent: &str,
    l: &Loaded,
    effective: &[String],
) -> Result<Vec<Value>, Problem> {
    let computed = backends(&l.servers, effective);
    let Some(stored) = &l.stored else {
        return Ok(computed
            .into_iter()
            .map(|b| {
                json!({"backend":b.backend,"transport":b.transport,"state":b.state,
                       "reason": if b.backend == "hosted" { Some("inherited") } else { b.reason },
                       "generation":0,"configDigest":null,"acknowledgedAt":null,
                       "fencedAt":null,"cleanup":"not_required"})
            })
            .collect());
    };
    let rows: Vec<(
        String,
        String,
        String,
        Option<String>,
        String,
        Option<String>,
        Option<String>,
        String,
    )> = sqlx::query_as(concat!(
        "SELECT backend,transport,state,reason,config_digest,",
        iso!("acknowledged_at"),
        ",",
        iso!("fenced_at"),
        ",cleanup_state FROM cowork_session_mcp_backend_receipts
              WHERE session_id=$1::text::uuid AND agent_id=$2::text::uuid AND generation=$3
              ORDER BY CASE backend WHEN 'hosted' THEN 0 ELSE 1 END"
    ))
    .bind(sid)
    .bind(agent)
    .bind(stored.generation)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(backend, transport, state, reason, digest, ack, fenced, cleanup)| {
                json!({"backend":backend,"transport":transport,"state":state,"reason":reason,
                   "generation":stored.generation,"configDigest":digest,"acknowledgedAt":ack,
                   "fencedAt":fenced,"cleanup":cleanup})
            },
        )
        .collect())
}

/// Queued or running turns of this employee in this session (14c's frozen identity), and whether
/// the selection changed or ended after each was reviewed.
async fn live_turns(tx: &mut Tx, sid: &str, agent: &str) -> Result<Vec<Value>, Problem> {
    let rows: Vec<(String, String, String, String, String, bool)> = sqlx::query_as(
        "SELECT t.session_id::text,t.id::text,t.run_id::text,t.tool_revision,t.state,
                EXISTS(SELECT 1 FROM cowork_session_mcp_selections s
                        WHERE s.session_id=t.session_id AND s.agent_id=t.agent_id
                          AND s.updated_at>t.created_at)
                OR EXISTS(SELECT 1 FROM cowork_session_mcp_ends e
                           WHERE e.session_id=t.session_id AND e.ended_at>t.created_at)
           FROM cowork_session_turns t
          WHERE t.session_id=$1::text::uuid AND t.agent_id=$2::text::uuid
            AND t.state IN ('queued','running')
          ORDER BY t.created_at DESC,t.id LIMIT 20",
    )
    .bind(sid)
    .bind(agent)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(session_id, turn_id, run_id, tool_revision, state, changed)| {
                let t = TurnIdentity {
                    session_id,
                    turn_id,
                    run_id,
                    tool_revision,
                };
                json!({"sessionId":t.session_id,"turnId":t.turn_id,"runId":t.run_id,
                   "toolRevision":t.tool_revision,"state":state,"changedSinceReview":changed})
            },
        )
        .collect())
}

pub(super) async fn view(
    ctx: &mut TenantScope,
    sid: &str,
    agent: &str,
    l: &Loaded,
) -> Result<Value, Problem> {
    let my_role = role(&mut ctx.tx, &ctx.tenant, sid).await?;
    let subset = l.subset();
    let (servers, effective) = resolve(&l.facts(&subset));
    let backends = backend_status(&mut ctx.tx, sid, agent, l, &effective).await?;
    let observed: String = sqlx::query_scalar(concat!("SELECT ", iso!("clock_timestamp()")))
        .fetch_one(&mut *ctx.tx)
        .await?;
    let live = live_turns(&mut ctx.tx, sid, agent).await?;
    let refusal = edit_refusal(my_role.as_deref(), &ctx.role, l);
    let revision = l.stored.as_ref().map_or(0, |s| s.revision);
    Ok(json!({
        "sessionId": sid,
        "companyId": l.company,
        "agent": {"id": agent, "name": l.agent_name, "status": l.agent_status,
                  "version": l.agent_version},
        "role": my_role,
        "canEdit": refusal.is_none(),
        "editRefusal": refusal,
        "selection": {
            "mode": subset.mode(),
            "tools": subset.tools(),
            "revision": revision,
            "generation": l.stored.as_ref().map_or(0, |s| s.generation),
            "updatedAt": l.stored.as_ref().map(|s| s.updated_at.clone()),
            "updatedBy": l.stored.as_ref().map(|s| s.updated_by.clone()),
        },
        "basis": {
            "agentVersion": l.agent_version,
            "policyVersion": l.policy_version,
            "discoveryDigest": discovery_digest(&l.servers),
        },
        "servers": servers,
        "effectiveTools": effective,
        "effectiveRevision": crate::resources::sessions::turns::tool_revision(&effective),
        "backends": backends,
        "liveTurns": live,
        "ended": l.ended.as_ref().map(|(at, by)| json!({"endedAt": at, "endedBy": by})),
        "maxTools": MAX_TOOLS,
        "observedAt": observed,
        "version": revision,
    }))
}

/// `GET /v1/cowork-sessions/{session_id}/mcp-selection/{agent_id}` (run.read, a role on the
/// session).
pub(super) async fn show(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((session, agent)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let sid = uuid_param("sessionId", &session)?;
        let agent = uuid_param("agentId", &agent)?;
        let l = load(&mut ctx.tx, &sid, &agent, false).await?;
        let body = view(&mut ctx, &sid, &agent, &l).await?;
        ctx.tx.commit().await?;
        crate::resources::write::response(StatusCode::OK, body)
    }
    .await
    .unwrap_or_else(|e: Problem| e.response(&id))
}

/// The session's cleanup receipt: the end (who, when) and, per backend that received
/// configuration in any generation, when new effects were denied and what is known about removal
/// of remote configuration.
pub(super) async fn receipt(tx: &mut Tx, sid: &str) -> Result<Value, Problem> {
    let ended: Option<(String, String)> = sqlx::query_as(concat!(
        "SELECT ",
        iso!("ended_at"),
        ",ended_by::text FROM cowork_session_mcp_ends WHERE session_id=$1::text::uuid"
    ))
    .bind(sid)
    .fetch_optional(&mut **tx)
    .await?;
    let items: Vec<String> = sqlx::query_scalar(concat!(
        "SELECT json_build_object('receiptId',r.id,'agentId',r.agent_id,'generation',r.generation,
                'backend',r.backend,'transport',r.transport,'configDigest',r.config_digest,
                'toolCount',jsonb_array_length(r.configuration->'tools'),
                'acknowledgedAt',",
        iso!("r.acknowledged_at"),
        ",'fencedAt',",
        iso!("r.fenced_at"),
        ",'newEffects',CASE WHEN r.fenced_at IS NULL THEN 'allowed' ELSE 'denied' END,
                'remoteConfiguration',CASE r.cleanup_state WHEN 'not_required' THEN 'none'
                                       ELSE r.cleanup_state END,
                'cleanedAt',",
        iso!("r.cleaned_at"),
        ")::text FROM cowork_session_mcp_backend_receipts r
          WHERE r.session_id=$1::text::uuid AND r.state IN ('applied','pending')
          ORDER BY r.agent_id,r.generation,r.backend"
    ))
    .bind(sid)
    .fetch_all(&mut **tx)
    .await?;
    let items: Vec<Value> = items
        .iter()
        .map(|i| records::parse(i))
        .collect::<Result<_, _>>()?;
    Ok(json!({
        "sessionId": sid,
        "state": if ended.is_some() { "ended" } else { "open" },
        "endedAt": ended.as_ref().map(|e| e.0.clone()),
        "endedBy": ended.as_ref().map(|e| e.1.clone()),
        "items": items,
    }))
}

/// `GET /v1/cowork-sessions/{session_id}/mcp-cleanup` (run.read, a role on the session).
pub(super) async fn cleanup(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(session): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let sid = uuid_param("sessionId", &session)?;
        records::session(&mut ctx.tx, &sid, false).await?;
        let body = receipt(&mut ctx.tx, &sid).await?;
        ctx.tx.commit().await?;
        Ok(Entity(body).into_response())
    }
    .await
    .unwrap_or_else(|e: Problem| e.response(&id))
}
