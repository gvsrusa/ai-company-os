//! Reading teams. `GET /v1/objectives/{objective_id}/teams?draftId=…` lists the teams of the
//! objective's applied plan (the named one, or the latest); `GET /v1/teams/{team_id}` reads one.
//! Owners, admins, members and auditors read them (`company.read` and `run.read`, as the team
//! board). A seat's mailbox count is given only to a current steward of its assignment; its
//! approval badge counts only the pending requests the reader may decide.
use super::{
    HEARTBEAT_STALE_SECONDS, Viewer, allowed_controls, applied_plan, execution, scope, uuid_param,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{Tx, input, query},
};
use axum::{
    extract::{Extension, Path, RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

macro_rules! iso {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}

const SEATS: &str = concat!(
    r#"SELECT s.id::text, s.team_id::text, s.version, s.assignment_key, s.task_id::text,
       t.title AS task_title, t.state AS task_state, s.agent_id::text, g.name AS agent_name,
       s.role, s.state, s.reasoning_generation, "#,
    iso!("s.generation_started_at"),
    r#" AS generation_started_at, s.paused_by::text, "#,
    iso!("s.paused_at"),
    r#" AS paused_at, s.removed_by::text, "#,
    iso!("s.removed_at"),
    r#" AS removed_at, "#,
    iso!("s.created_at"),
    r#" AS created_at,
       cr.id::text AS run_id, cr.state AS run_state, "#,
    iso!("cr.created_at"),
    r#" AS run_created_at, "#,
    iso!("hb.at"),
    r#" AS heartbeat_at,
       coalesce(cr.state IN ('queued','running')
         AND coalesce(hb.at, cr.created_at) < now() - make_interval(secs => $2), false) AS stale,
       team_mail_steward(s.tenant_id, s.task_id) AS steward,
       (SELECT count(*) FROM team_mail_deliveries d
         WHERE d.tenant_id = s.tenant_id AND d.draft_id = s.draft_id AND d.recipient_key = s.assignment_key
           AND d.state = 'delivered'
           AND NOT EXISTS (SELECT 1 FROM team_mail_acknowledgements k
                            WHERE k.tenant_id = d.tenant_id AND k.envelope_id = d.envelope_id))::int AS unread,
       (SELECT count(*) FROM team_mail_deliveries d
         WHERE d.tenant_id = s.tenant_id AND d.draft_id = s.draft_id AND d.recipient_key = s.assignment_key
       )::int AS messages,
       (SELECT count(*) FROM approval_requests ar
          JOIN agent_runs x ON x.tenant_id = ar.tenant_id AND x.id = ar.run_id
         WHERE x.task_id = s.task_id AND ar.status = 'pending' AND ar.expires_at > now()
           AND $3 = ANY (CASE ar.approver_role WHEN 'owner' THEN ARRAY['owner']
                                               WHEN 'admin' THEN ARRAY['owner','admin']
                                               ELSE ARRAY['owner','admin','member'] END)
           AND ar.requested_by_id IS DISTINCT FROM auth.current_user_id()
           AND x.initiated_by IS DISTINCT FROM auth.current_user_id()
           AND NOT EXISTS (SELECT 1 FROM approval_decisions ad
                            WHERE ad.request_id = ar.id AND ad.actor_id = auth.current_user_id()
                              AND ad.policy_version = ar.policy_version))::int AS approvals,
       (SELECT count(*) FROM agent_runs x
         WHERE x.tenant_id = s.tenant_id AND x.task_id = s.task_id AND x.review_of_run_id IS NULL)::int AS runs,
       (SELECT count(*) FROM team_seat_controls c WHERE c.tenant_id = s.tenant_id AND c.seat_id = s.id)::int AS receipts,
       lc.kind AS last_control_kind, lc.requested_by::text AS last_control_by, "#,
    iso!("lc.created_at"),
    r#" AS last_control_at,
       dl.id::text AS delegation_id, dl.status AS delegation_status, dl.leader_key AS delegation_leader,
       (SELECT count(*) FROM team_assignments a
         WHERE a.tenant_id = s.tenant_id AND a.draft_id = s.draft_id AND a.leader_key = s.assignment_key
           AND a.status IN ('proposed','approved','admitted'))::int AS leading,
       (team_roster_authority(s.tenant_id, s.team_id)
          OR team_mail_steward(s.tenant_id, s.task_id)) AS acts
  FROM team_seats s
  LEFT JOIN tasks t ON t.tenant_id = s.tenant_id AND t.id = s.task_id
  LEFT JOIN agents g ON g.tenant_id = s.tenant_id AND g.id = s.agent_id
  LEFT JOIN LATERAL (
    SELECT r.id, r.state, r.created_at FROM agent_runs r
     WHERE r.tenant_id = s.tenant_id AND r.task_id = s.task_id AND r.review_of_run_id IS NULL
       AND (s.reasoning_generation = 1 OR r.created_at >= s.generation_started_at)
       AND NOT EXISTS (SELECT 1 FROM team_seat_controls c
                        WHERE c.tenant_id = s.tenant_id AND c.seat_id = s.id AND c.superseded_run_id = r.id)
     ORDER BY r.created_at DESC, r.id DESC LIMIT 1) cr ON true
  LEFT JOIN LATERAL (SELECT max(e.created_at) AS at FROM run_events e
                      WHERE e.tenant_id = s.tenant_id AND e.run_id = cr.id) hb ON true
  LEFT JOIN LATERAL (SELECT c.kind, c.requested_by, c.created_at FROM team_seat_controls c
                      WHERE c.tenant_id = s.tenant_id AND c.seat_id = s.id
                      ORDER BY c.created_at DESC, c.id DESC LIMIT 1) lc ON true
  LEFT JOIN LATERAL (SELECT a.id, a.status, a.leader_key FROM team_assignments a
                      WHERE a.tenant_id = s.tenant_id AND a.draft_id = s.draft_id
                        AND a.child_key = s.assignment_key AND a.status IN ('proposed','approved','admitted')
                      ORDER BY a.created_at DESC, a.id DESC LIMIT 1) dl ON true
 WHERE s.team_id = $1::text::uuid AND ($4::text IS NULL OR s.id = $4::text::uuid)
 ORDER BY (s.state = 'removed'), (s.role = 'leader') DESC, s.created_at, s.id"#
);

/// The seats of one team (or one seat), as the caller reads them.
pub(super) async fn seats(
    tx: &mut Tx,
    team: &str,
    team_active: bool,
    seat: Option<&str>,
    v: &Viewer<'_>,
) -> Result<Vec<Value>, Problem> {
    let rows = sqlx::query(SEATS)
        .bind(team)
        .bind(HEARTBEAT_STALE_SECONDS as f64)
        .bind(v.role)
        .bind(seat)
        .fetch_all(&mut **tx)
        .await?;
    rows.iter()
        .map(|r| {
            let at = |k: &str| r.try_get::<Option<String>, _>(k);
            let state: String = r.try_get("state")?;
            let run_state: Option<String> = r.try_get("run_state")?;
            let exec = execution(run_state.as_deref(), r.try_get("stale")?);
            let steward: bool = r.try_get("steward")?;
            let acts = v.writer() && r.try_get::<bool, _>("acts")?;
            let by_at = |by: &str, when: &str| -> Result<Value, Problem> {
                Ok(match (at(by)?, at(when)?) {
                    (Some(b), Some(w)) => json!({"by":b,"at":w}),
                    _ => Value::Null,
                })
            };
            Ok(json!({
                "id": r.try_get::<&str,_>("id")?,
                "teamId": r.try_get::<&str,_>("team_id")?,
                "version": r.try_get::<i32,_>("version")?,
                "assignment": {"key": r.try_get::<&str,_>("assignment_key")?,
                    "taskId": r.try_get::<&str,_>("task_id")?,
                    "title": r.try_get::<Option<&str>,_>("task_title")?,
                    "state": r.try_get::<Option<&str>,_>("task_state")?},
                "employee": {"id": r.try_get::<&str,_>("agent_id")?,
                    "name": r.try_get::<Option<&str>,_>("agent_name")?},
                "role": r.try_get::<&str,_>("role")?,
                "state": state,
                "reasoningGeneration": r.try_get::<i32,_>("reasoning_generation")?,
                "generationStartedAt": r.try_get::<&str,_>("generation_started_at")?,
                "execution": exec,
                "run": match at("run_id")? {
                    Some(id) => json!({"id": id, "state": run_state, "createdAt": at("run_created_at")?}),
                    None => Value::Null,
                },
                "heartbeatAt": at("heartbeat_at")?,
                "pause": by_at("paused_by", "paused_at")?,
                "removal": by_at("removed_by", "removed_at")?,
                "lastControl": match at("last_control_kind")? {
                    Some(k) => json!({"kind": k, "by": at("last_control_by")?, "at": at("last_control_at")?}),
                    None => Value::Null,
                },
                "mailbox": if steward {
                    json!({"unacknowledged": r.try_get::<i32,_>("unread")?})
                } else { Value::Null },
                "approvals": {"eligible": r.try_get::<i32,_>("approvals")?},
                "delegation": {
                    "asChild": match at("delegation_id")? {
                        Some(id) => json!({"id": id, "status": at("delegation_status")?,
                            "leaderKey": at("delegation_leader")?}),
                        None => Value::Null,
                    },
                    "leading": r.try_get::<i32,_>("leading")?,
                },
                "history": {"runs": r.try_get::<i32,_>("runs")?,
                    "messages": if steward { json!(r.try_get::<i32,_>("messages")?) } else { Value::Null },
                    "receipts": r.try_get::<i32,_>("receipts")?},
                "createdAt": r.try_get::<&str,_>("created_at")?,
                "allowedControls": allowed_controls(team_active, &state, exec, acts, acts && v.starter()),
                "viewer": {"steward": steward},
            }))
        })
        .collect()
}

const TEAM: &str = concat!(
    r#"SELECT t.id::text, t.objective_id::text, t.draft_id::text, t.project_id::text,
       p.name AS project_name, t.name, t.workspace, t.status, t.roster_revision,
       t.client_request_id, t.created_by::text, "#,
    iso!("t.created_at"),
    r#" AS created_at, t.closed_by::text, "#,
    iso!("t.closed_at"),
    r#" AS closed_at, team_roster_authority(t.tenant_id, t.id) AS roster
  FROM teams t
  JOIN projects p ON p.tenant_id = t.tenant_id AND p.id = t.project_id
 WHERE ($1::text IS NULL OR t.id = $1::text::uuid)
   AND ($2::text IS NULL OR t.draft_id = $2::text::uuid)
 ORDER BY (t.status = 'active') DESC, t.created_at DESC, t.id DESC"#
);

/// Teams (one by id, or a plan's), with their seats and the plan's latest aggregate decisions.
pub(super) async fn teams(
    tx: &mut Tx,
    id: Option<&str>,
    draft: Option<&str>,
    v: &Viewer<'_>,
) -> Result<Vec<Value>, Problem> {
    let rows = sqlx::query(TEAM)
        .bind(id)
        .bind(draft)
        .fetch_all(&mut **tx)
        .await?;
    let mut out = Vec::with_capacity(rows.len());
    for r in &rows {
        let team: String = r.try_get("id")?;
        let draft: String = r.try_get("draft_id")?;
        let status: String = r.try_get("status")?;
        let active = status == "active";
        let seats = seats(tx, &team, active, None, v).await?;
        let aggregates = aggregates(tx, &draft).await?;
        let roster = v.writer() && r.try_get::<bool, _>("roster")?;
        out.push(json!({
            "id": team,
            "objectiveId": r.try_get::<&str,_>("objective_id")?,
            "draftId": draft,
            "project": {"id": r.try_get::<&str,_>("project_id")?, "name": r.try_get::<&str,_>("project_name")?},
            "name": r.try_get::<&str,_>("name")?,
            "workspace": r.try_get::<&str,_>("workspace")?,
            "status": status,
            "rosterRevision": r.try_get::<i32,_>("roster_revision")?,
            "clientRequestId": r.try_get::<&str,_>("client_request_id")?,
            "createdBy": r.try_get::<&str,_>("created_by")?,
            "createdAt": r.try_get::<&str,_>("created_at")?,
            "closed": match (r.try_get::<Option<String>,_>("closed_by")?, r.try_get::<Option<String>,_>("closed_at")?) {
                (Some(b), Some(a)) => json!({"by": b, "at": a}),
                _ => Value::Null,
            },
            "seats": seats,
            "aggregates": aggregates,
            "viewer": {"canEditRoster": roster && active, "canClose": roster && active},
        }));
    }
    Ok(out)
}

/// The plan's latest independent aggregate decisions (17b), with their pinned selections.
async fn aggregates(tx: &mut Tx, draft: &str) -> Result<Vec<Value>, Problem> {
    let rows = sqlx::query(concat!(
        r#"SELECT id::text, leader_key, decision, reviewer_id::text, selection::text, criteria::text, "#,
        iso!("created_at"),
        r#" AS created_at FROM team_assignment_reviews
          WHERE draft_id = $1::text::uuid ORDER BY created_at DESC, id DESC LIMIT 20"#
    ))
    .bind(draft)
    .fetch_all(&mut **tx)
    .await?;
    rows.iter()
        .map(|r| {
            let parse = |k: &str| -> Result<Value, Problem> {
                serde_json::from_str(r.try_get::<&str, _>(k)?).map_err(|_| Problem::Internal)
            };
            let selection = parse("selection")?;
            let criteria = parse("criteria")?;
            Ok(json!({
                "id": r.try_get::<&str,_>("id")?,
                "leaderKey": r.try_get::<&str,_>("leader_key")?,
                "decision": r.try_get::<&str,_>("decision")?,
                "reviewerId": r.try_get::<&str,_>("reviewer_id")?,
                "createdAt": r.try_get::<&str,_>("created_at")?,
                "criteria": criteria.as_array().map(|l| l.iter().map(|c| json!({
                    "criterion": c["criterion"], "met": c["met"]})).collect::<Vec<_>>()).unwrap_or_default(),
                "selection": selection.as_array().map(|l| l.iter().map(|s| json!({
                    "resultId": s["resultId"], "digest": s["digest"], "path": s["path"],
                    "childKey": s["childKey"]})).collect::<Vec<_>>()).unwrap_or_default(),
            }))
        })
        .collect()
}

pub(super) async fn read_scope(
    app: &App,
    headers: &HeaderMap,
) -> Result<crate::resources::TenantScope, Problem> {
    let ctx = scope(app, headers, None, "company.read").await?;
    if !aicos_authz::can(&ctx.role, "run.read") {
        return Err(Problem::Forbidden);
    }
    Ok(ctx)
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(objective): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    list_inner(&app, &headers, &objective, raw.as_deref().unwrap_or_default())
        .await
        .map(|v| Entity(v).into_response())
        .unwrap_or_else(|e| e.response(&id))
}

async fn list_inner(
    app: &App,
    headers: &HeaderMap,
    objective: &str,
    raw: &str,
) -> Result<Value, Problem> {
    let mut ctx = read_scope(app, headers).await?;
    let objective = uuid_param("objectiveId", objective)?;
    let fields = query::fields(raw);
    let mut errors = vec![];
    let wanted = fields
        .contains_key("draftId")
        .then(|| query::uuid(&fields, "draftId", &mut errors).map(str::to_ascii_lowercase))
        .flatten();
    input::check_keys(&fields, &["draftId"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let plan = applied_plan(&mut ctx.tx, &objective, wanted.as_deref()).await?;
    let Some((draft, _, _)) = plan else {
        if wanted.is_some() {
            return Err(Problem::Missing);
        }
        ctx.tx.commit().await?;
        return Ok(json!({"objectiveId": objective, "draftId": null, "teams": [],
            "viewer": {"canCreate": false}}));
    };
    let v = Viewer { role: &ctx.role };
    let teams = teams(&mut ctx.tx, None, Some(&draft), &v).await?;
    let can_create = v.writer() && !teams.iter().any(|t| t["status"] == "active");
    ctx.tx.commit().await?;
    Ok(json!({"objectiveId": objective, "draftId": draft, "teams": teams,
        "viewer": {"canCreate": can_create}}))
}

pub(super) async fn one(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(team): Path<String>,
    headers: HeaderMap,
) -> Response {
    one_inner(&app, &headers, &team)
        .await
        .map(|v| Entity(v).into_response())
        .unwrap_or_else(|e| e.response(&id))
}

async fn one_inner(app: &App, headers: &HeaderMap, team: &str) -> Result<Value, Problem> {
    let mut ctx = read_scope(app, headers).await?;
    let team = uuid_param("teamId", team)?;
    let v = Viewer { role: &ctx.role };
    let t = teams(&mut ctx.tx, Some(&team), None, &v)
        .await?
        .pop()
        .ok_or(Problem::Missing)?;
    ctx.tx.commit().await?;
    Ok(t)
}

/// One team as the caller reads it inside a write's transaction.
pub(super) async fn team(
    ctx: &mut crate::resources::TenantScope,
    team: &str,
) -> Result<Value, Problem> {
    let v = Viewer { role: &ctx.role };
    teams(&mut ctx.tx, Some(team), None, &v)
        .await?
        .pop()
        .ok_or(Problem::Missing)
}
