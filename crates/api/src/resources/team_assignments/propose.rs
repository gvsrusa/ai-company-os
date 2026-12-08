//! Proposing a delegation. `POST /v1/objectives/{objective_id}/team-assignments`: a person who
//! acts for the leader assignment (its reviewer, or the sponsor of its active mandate) proposes
//! bounded child work for another assignment of the same applied plan.
//! `POST /v1/agent-runs/{run_id}/team-assignments`: the leader's current run proposes it, with its
//! signed run envelope; the leader, the parent mandate and its sponsor come from the run, never
//! from the body. The client request id makes a proposal idempotent per leader: the same request
//! returns the original (200); a different one under the same id is refused (409). A proposal
//! starts nothing and reserves nothing.
use super::{
    Delegation, Viewer, applied_plan, client_id, coded, forbidden, plan_key, run_sender, scope,
    sha256, shared_path, uuid_param,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{Tx, change::Change, input, valid_dto_uuid},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};
use sqlx::Row;

/// Most permitted paths one delegation names.
const PATHS_MAX: usize = 20;

#[cfg_attr(test, derive(Debug))]
struct Terms {
    child: String,
    client: String,
    summary: String,
    paths: Vec<String>,
    cap: i64,
    expires: chrono::DateTime<chrono::Utc>,
}

/// The terms shared by person and run proposals; `extra` names the keys only one of them takes.
fn terms(body: &Map<String, Value>, extra: &[&str], errors: &mut Vec<Value>) -> Option<Terms> {
    let child = match body.get("childKey").and_then(Value::as_str) {
        Some(s) if plan_key(s) => s.to_owned(),
        _ => {
            errors.push(issue("childKey", "Expected an assignment key of the plan"));
            String::new()
        }
    };
    let client = match body.get("clientRequestId").and_then(Value::as_str) {
        Some(s) if client_id(s) => s.to_owned(),
        _ => {
            errors.push(issue(
                "clientRequestId",
                "Expected 8-128 characters of letters, digits and . _ : -",
            ));
            String::new()
        }
    };
    let scope = body.get("scope").and_then(Value::as_object);
    let summary = match scope {
        Some(s) => input::text(s.get("summary"), "scope.summary", 1, 2000, errors)
            .unwrap_or_default()
            .to_owned(),
        None => {
            errors.push(issue("scope", "Expected {summary, paths}"));
            String::new()
        }
    };
    let mut paths = Vec::new();
    if let Some(s) = scope {
        let mut keys = vec![];
        input::check_keys(s, &["summary", "paths"], &mut keys);
        if !keys.is_empty() {
            errors.push(issue("scope", "Expected only summary and paths"));
        }
        match s.get("paths") {
            None => {}
            Some(Value::Array(list)) if list.len() <= PATHS_MAX => {
                for (i, p) in list.iter().enumerate() {
                    match p.as_str() {
                        Some(p) if shared_path(p) && !paths.iter().any(|x| x == p) => {
                            paths.push(p.to_owned())
                        }
                        _ => errors.push(issue(
                            &format!("scope.paths.{i}"),
                            "Expected a distinct relative path (no leading /, no . or .. segment)",
                        )),
                    }
                }
            }
            Some(_) => errors.push(issue(
                "scope.paths",
                &format!("Expected at most {PATHS_MAX} paths"),
            )),
        }
    }
    let cap = match body.get("capMicros").and_then(Value::as_i64) {
        Some(n) if (1..=1_000_000_000_000).contains(&n) => n,
        _ => {
            errors.push(issue(
                "capMicros",
                "Expected a positive whole number of micro-dollars",
            ));
            0
        }
    };
    let expires = body
        .get("expiresAt")
        .and_then(Value::as_str)
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.with_timezone(&chrono::Utc));
    if expires.is_none() {
        errors.push(issue("expiresAt", "Expected an ISO-8601 date-time"));
    }
    let mut keys = vec![
        "childKey",
        "clientRequestId",
        "scope",
        "capMicros",
        "expiresAt",
    ];
    keys.extend_from_slice(extra);
    input::check_keys(body, &keys, errors);
    expires.map(|expires| Terms {
        child,
        client,
        summary,
        paths,
        cap,
        expires,
    })
}

/// What was proposed under the client request id; a replay must reproduce it exactly.
fn digest(t: &Terms) -> String {
    sha256(
        &json!([
            "team-assignment v1",
            t.child,
            t.summary,
            t.paths,
            t.cap,
            t.expires.timestamp_millis()
        ])
        .to_string(),
    )
}

pub(super) async fn propose(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(objective): Path<String>,
    req: Request,
) -> Response {
    propose_inner(&app, &id, objective, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn propose_inner(
    app: &App,
    id: &RequestId,
    objective: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let objective = uuid_param("objectiveId", &objective)?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let draft = match body.get("draftId").and_then(Value::as_str) {
        Some(s) if valid_dto_uuid(s) => s.to_ascii_lowercase(),
        _ => {
            errors.push(issue("draftId", "Invalid UUID"));
            String::new()
        }
    };
    let leader = match body.get("leaderKey").and_then(Value::as_str) {
        Some(s) if plan_key(s) => s.to_owned(),
        _ => {
            errors.push(issue("leaderKey", "Expected an assignment key of the plan"));
            String::new()
        }
    };
    let t = terms(body, &["draftId", "leaderKey"], &mut errors);
    if let Some(t) = &t
        && !leader.is_empty()
        && t.child == leader
    {
        errors.push(issue(
            "childKey",
            "Delegate to another assignment than the leader",
        ));
    }
    let t = match t {
        Some(t) if errors.is_empty() => t,
        _ => return Err(input::invalid(errors)),
    };
    let (draft, company, project) = applied_plan(&mut ctx.tx, &objective, Some(&draft))
        .await?
        .ok_or(Problem::MissingDetail(
            "That plan is not an applied plan of this objective.",
        ))?;
    let acts: Option<bool> = sqlx::query_scalar(
        "SELECT team_mail_steward(t.tenant_id, t.id) FROM plan_draft_tasks k
           JOIN tasks t ON t.tenant_id=k.tenant_id AND t.id=k.created_task_id
          WHERE k.draft_id=$1::text::uuid AND k.key=$2",
    )
    .bind(&draft)
    .bind(&leader)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    match acts {
        None => {
            return Err(Problem::MissingDetail(
                "The leader is not an assignment of this plan.",
            ));
        }
        Some(false) => {
            return Err(forbidden(
                "team_assignment_leader_required",
                "You don't act for the leader assignment: only its reviewer, or the sponsor of its active mandate, delegates its work. Nothing was proposed.",
            ));
        }
        Some(true) => {}
    }
    let mandate: Option<(String, String)> = sqlx::query_as(
        "SELECT m.id::text, m.sponsor_id::text FROM run_mandates m
           JOIN plan_draft_tasks k ON k.tenant_id=m.tenant_id AND k.created_task_id=m.task_id
          WHERE k.draft_id=$1::text::uuid AND k.key=$2 AND m.status='active' AND m.expires_at > now()
          ORDER BY m.created_at DESC, m.id DESC LIMIT 1",
    )
    .bind(&draft)
    .bind(&leader)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some((mandate, sponsor)) = mandate else {
        return Err(coded(
            "team_assignment_parent_inactive",
            "The leader works under no active mandate, so there is no parent authority or spend envelope to delegate from. Nothing was proposed.",
        ));
    };
    let proposal = Proposal {
        objective,
        company,
        project,
        draft,
        leader,
        mandate,
        sponsor,
        proposer: ctx.user.clone(),
        parent_run: None,
    };
    let (status, dto) = insert(&mut ctx, id, &proposal, &t).await?;
    ctx.tx.commit().await?;
    Ok((status, Entity(dto)).into_response())
}

pub(super) async fn propose_as_run(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    req: Request,
) -> Response {
    propose_as_run_inner(&app, &id, run, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn propose_as_run_inner(
    app: &App,
    id: &RequestId,
    run: String,
    req: Request,
) -> Result<Response, Problem> {
    // Authenticate the run before reading anything it sent.
    super::run_envelope(app, req.headers(), &run)?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    for k in ["leaderKey", "draftId", "sponsorId", "parentMandateId"] {
        if body.contains_key(k) {
            errors.push(issue(
                k,
                "The leader, plan and parent authority come from the authenticated run; they cannot be supplied",
            ));
        }
    }
    let t = terms(
        body,
        &["leaderKey", "draftId", "sponsorId", "parentMandateId"],
        &mut errors,
    );
    let t = match t {
        Some(t) if errors.is_empty() => t,
        _ => return Err(input::invalid(errors)),
    };
    let (mut ctx, s) =
        run_sender(app, req.headers(), &run, "team_assignment_leader_required").await?;
    if t.child == s.key {
        return Err(input::invalid(vec![issue(
            "childKey",
            "Delegate to another assignment than the leader",
        )]));
    }
    let (company, project): (String, String) = sqlx::query_as(
        "SELECT company_id::text, project_id::text FROM plan_drafts WHERE id=$1::text::uuid",
    )
    .bind(&s.draft)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let proposal = Proposal {
        objective: s.objective,
        company,
        project,
        draft: s.draft,
        leader: s.key,
        mandate: s.mandate,
        sponsor: s.sponsor.clone(),
        proposer: s.sponsor,
        parent_run: Some(s.run),
    };
    let (status, dto) = insert(&mut ctx, id, &proposal, &t).await?;
    ctx.tx.commit().await?;
    Ok((status, Entity(dto)).into_response())
}

struct Proposal {
    objective: String,
    company: String,
    project: String,
    draft: String,
    leader: String,
    mandate: String,
    sponsor: String,
    proposer: String,
    parent_run: Option<String>,
}

fn key_reused() -> Problem {
    coded(
        "team_assignment_key_reused",
        "This client request id was already used for a different delegation from this leader; nothing was proposed. Use a new id for new work.",
    )
}

/// Replays or records the proposal; returns 200 with the original, or 201 with the new one.
async fn insert(
    ctx: &mut crate::resources::TenantScope,
    id: &RequestId,
    p: &Proposal,
    t: &Terms,
) -> Result<(StatusCode, Value), Problem> {
    let v = Viewer {
        user: &ctx.user,
        role: &ctx.role,
    };
    let tx: &mut Tx = &mut ctx.tx;
    // One proposal at a time per leader: the replay check and the insert agree.
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('team_assignment:' || $1 || ':' || $2, 0))",
    )
    .bind(&p.draft)
    .bind(&p.leader)
    .execute(&mut **tx)
    .await?;
    let request = digest(t);
    let previous: Option<(String, String)> = sqlx::query_as(
        "SELECT id::text, request_digest FROM team_assignments
          WHERE draft_id=$1::text::uuid AND leader_key=$2 AND client_request_id=$3",
    )
    .bind(&p.draft)
    .bind(&p.leader)
    .bind(&t.client)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some((key, stored)) = previous {
        if stored != request {
            return Err(key_reused());
        }
        let d = super::one(tx, &key, &v).await?;
        return Ok((StatusCode::OK, d.dto));
    }
    let child = sqlx::query(
        "SELECT t.id::text AS task_id, t.state, t.company_id::text AS company FROM plan_draft_tasks k
           JOIN tasks t ON t.tenant_id=k.tenant_id AND t.id=k.created_task_id
          WHERE k.draft_id=$1::text::uuid AND k.key=$2",
    )
    .bind(&p.draft)
    .bind(&t.child)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::MissingDetail(
        "The child is not an assignment of this plan.",
    ))?;
    if matches!(child.try_get::<&str, _>("state")?, "accepted" | "cancelled") {
        return Err(coded(
            "team_assignment_child_unavailable",
            "The child assignment is closed, so it cannot take delegated work. Nothing was proposed.",
        ));
    }
    let leader_task: String = sqlx::query_scalar(
        "SELECT created_task_id::text FROM plan_draft_tasks WHERE draft_id=$1::text::uuid AND key=$2",
    )
    .bind(&p.draft)
    .bind(&p.leader)
    .fetch_one(&mut **tx)
    .await?;
    let m = sqlx::query(
        "SELECT budget_micros - review_share_micros AS envelope, expires_at,
                status='active' AND expires_at > now() AS active
           FROM run_mandates WHERE id=$1::text::uuid",
    )
    .bind(&p.mandate)
    .fetch_one(&mut **tx)
    .await?;
    if !m.try_get::<bool, _>("active")? {
        return Err(coded(
            "team_assignment_parent_inactive",
            "The parent mandate is no longer active. Nothing was proposed.",
        ));
    }
    let envelope: i64 = m.try_get("envelope")?;
    let parent_expiry: chrono::DateTime<chrono::Utc> = m.try_get("expires_at")?;
    if t.cap > envelope {
        return Err(coded(
            "team_assignment_scope_exceeded",
            format!(
                "The cap is more than the parent mandate's spend envelope of {envelope} micro-dollars. Nothing was proposed."
            ),
        ));
    }
    if t.expires > parent_expiry || t.expires <= chrono::Utc::now() + chrono::Duration::minutes(1) {
        return Err(coded(
            "team_assignment_scope_exceeded",
            "The expiry must be at least a minute away and no later than the parent mandate's. Nothing was proposed.",
        ));
    }
    let inserted = sqlx::query_scalar::<_, String>(
        "INSERT INTO team_assignments (tenant_id, company_id, project_id, objective_id, draft_id,
            leader_key, leader_task_id, child_key, child_task_id, parent_mandate_id, sponsor_id,
            parent_run_id, proposed_by, client_request_id, request_digest, scope_summary, scope_paths,
            cap_micros, expires_at)
         SELECT auth.current_tenant_id(), $1::text::uuid, $2::text::uuid, $3::text::uuid, $4::text::uuid,
            $5, $6::text::uuid, $7, $8::text::uuid, $9::text::uuid, $10::text::uuid, $11::text::uuid,
            $12::text::uuid, $13, $14, $15, $16, $17, $18
         RETURNING id::text",
    )
    .bind(&p.company)
    .bind(&p.project)
    .bind(&p.objective)
    .bind(&p.draft)
    .bind(&p.leader)
    .bind(&leader_task)
    .bind(&t.child)
    .bind(child.try_get::<&str, _>("task_id")?)
    .bind(&p.mandate)
    .bind(&p.sponsor)
    .bind(&p.parent_run)
    .bind(&p.proposer)
    .bind(&t.client)
    .bind(&request)
    .bind(&t.summary)
    .bind(&t.paths)
    .bind(t.cap)
    .bind(t.expires)
    .fetch_one(&mut **tx)
    .await;
    let key = match inserted {
        Ok(k) => k,
        Err(sqlx::Error::Database(e)) if e.constraint() == Some("team_assignment_request") => {
            return Err(key_reused());
        }
        Err(e) => return Err(e.into()),
    };
    // Activity carries identities and amounts only, never the scope text.
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "team_assignment",
        version: 1,
    }
    .record_as(
        &mut ctx.tx,
        if p.parent_run.is_some() {
            "service"
        } else {
            "human"
        },
        "team_assignment.proposed",
        "TeamAssignmentProposed",
        json!({"draftId":p.draft,"leaderKey":p.leader,"childKey":t.child,"capMicros":t.cap,
            "parentMandateId":p.mandate,"parentRunId":p.parent_run}),
        json!({"assignmentId":key,"objectiveId":p.objective,"draftId":p.draft}),
    )
    .await?;
    let v = Viewer {
        user: &ctx.user,
        role: &ctx.role,
    };
    let Delegation { dto, .. } = super::one(&mut ctx.tx, &key, &v).await?;
    Ok((StatusCode::CREATED, dto))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok() -> Map<String, Value> {
        json!({"childKey":"api","clientRequestId":"req-0001","capMicros":200000,
            "expiresAt":"2030-01-01T00:00:00Z",
            "scope":{"summary":"  Build the orders endpoint  ","paths":["api/orders"]}})
        .as_object()
        .cloned()
        .unwrap_or_default()
    }

    #[test]
    fn terms_are_normalized_and_strict() {
        let mut errors = vec![];
        let t = terms(&ok(), &[], &mut errors);
        assert!(errors.is_empty(), "{errors:?}");
        let Some(t) = t else { panic!() };
        assert_eq!(t.summary, "Build the orders endpoint");
        assert_eq!(t.paths, vec!["api/orders".to_owned()]);
        for (k, v) in [
            ("childKey", json!("Api")),
            ("clientRequestId", json!("short")),
            ("capMicros", json!(0)),
            ("expiresAt", json!("tomorrow")),
            ("scope", json!({"summary":"x","paths":["../etc"]})),
            ("scope", json!({"summary":"x","paths":["a","a"]})),
            ("scope", json!({"summary":"  "})),
            ("scope", json!({"summary":"x","extra":1})),
            ("leaderKey", json!("schema")),
        ] {
            let mut b = ok();
            b.insert(k.into(), v.clone());
            let mut errors = vec![];
            let _ = terms(&b, &[], &mut errors);
            assert!(!errors.is_empty(), "{k}={v}");
        }
    }

    #[test]
    fn the_digest_binds_every_term() {
        let mut e = vec![];
        let Some(base) = terms(&ok(), &[], &mut e) else {
            panic!()
        };
        for (k, v) in [
            ("childKey", json!("feed")),
            ("capMicros", json!(200001)),
            ("expiresAt", json!("2030-01-01T00:00:01Z")),
            (
                "scope",
                json!({"summary":"Build the orders endpoint","paths":[]}),
            ),
        ] {
            let mut b = ok();
            b.insert(k.into(), v);
            let Some(changed) = terms(&b, &[], &mut e) else {
                panic!()
            };
            assert_ne!(digest(&changed), digest(&base), "{k}");
        }
        let Some(same) = terms(&ok(), &[], &mut e) else {
            panic!()
        };
        assert_eq!(digest(&same), digest(&base));
    }
}
