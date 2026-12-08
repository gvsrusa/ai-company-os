//! Setting up a team and editing its roster.
//!
//! - `POST /v1/objectives/{objective_id}/teams`: an owner or admin, or a member who acts for the
//!   chosen leader assignment, sets up the one active team of an applied plan: its workspace, the
//!   leader seat and member seats. The client request id makes setup idempotent per objective.
//! - `PATCH /v1/teams/{team_id}` (If-Match: roster revision): rename or close the team.
//! - `POST /v1/teams/{team_id}/seats` (If-Match): add a member seat.
//! - `PATCH /v1/teams/{team_id}/seats/{seat_id}` (If-Match): re-assign the seat's employee (which
//!   starts its next reasoning generation), promote it to leader (the current leader becomes a
//!   member), or remove it. Removal fences the seat's earlier runs and keeps their reservations for
//!   settlement; the leader is never removed or demoted without a successor.
//!
//! Every roster edit advances the roster revision; a stale revision is refused (412) so two people
//! editing the roster never overwrite each other.
use super::{
    SEATS_MAX, applied_plan, client_id, coded, forbidden, hold_task, plan_key, read, scope,
    sha256, uuid_param,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{TenantScope, change::Change, input, valid_dto_uuid, write},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};
use sqlx::Row;

fn roster_required() -> Problem {
    forbidden(
        "team_roster_authority_required",
        "Only an owner, an admin, or a person who acts for the team's leader assignment changes its roster. Nothing was changed.",
    )
}

fn invalid_seat(detail: impl Into<String>) -> Problem {
    coded("team_seat_invalid", detail)
}

fn stale(current: i32) -> Problem {
    Problem::PreconditionFailed(
        "The team's roster changed since you read it; reload and edit again.",
        Some(current),
    )
}

struct SeatInput {
    key: String,
    agent: String,
    role: &'static str,
}

fn seat_input(
    v: &Value,
    at: &str,
    roles: bool,
    errors: &mut Vec<Value>,
) -> Option<SeatInput> {
    let Some(o) = v.as_object() else {
        errors.push(issue(at, "Expected {assignmentKey, agentId, role}"));
        return None;
    };
    let key = match o.get("assignmentKey").and_then(Value::as_str) {
        Some(s) if plan_key(s) => s.to_owned(),
        _ => {
            errors.push(issue(
                &format!("{at}assignmentKey"),
                "Expected an assignment key of the plan",
            ));
            String::new()
        }
    };
    let agent = match o.get("agentId").and_then(Value::as_str) {
        Some(s) if valid_dto_uuid(s) => s.to_ascii_lowercase(),
        _ => {
            errors.push(issue(&format!("{at}agentId"), "Invalid UUID"));
            String::new()
        }
    };
    let role = if roles {
        match o.get("role").and_then(Value::as_str) {
            Some("leader") => "leader",
            Some("member") => "member",
            _ => {
                errors.push(issue(&format!("{at}role"), "Expected leader or member"));
                "member"
            }
        }
    } else {
        "member"
    };
    let keys: &[&str] = if roles {
        &["assignmentKey", "agentId", "role"]
    } else {
        &["assignmentKey", "agentId"]
    };
    input::check_keys(o, keys, errors);
    Some(SeatInput { key, agent, role })
}

/// The assignment's task (an assignment the plan created, still open) and the employee (of the
/// company, not retired), or a stable refusal.
async fn resolve_seat(
    ctx: &mut TenantScope,
    draft: &str,
    company: &str,
    s: &SeatInput,
) -> Result<String, Problem> {
    let task = sqlx::query(
        "SELECT t.id::text AS id, t.state FROM plan_draft_tasks k
           JOIN tasks t ON t.tenant_id=k.tenant_id AND t.id=k.created_task_id
          WHERE k.draft_id=$1::text::uuid AND k.key=$2",
    )
    .bind(draft)
    .bind(&s.key)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or_else(|| {
        invalid_seat(format!(
            "{} is not an assignment this plan created. Nothing was changed.",
            s.key
        ))
    })?;
    if matches!(task.try_get::<&str, _>("state")?, "accepted" | "cancelled") {
        return Err(invalid_seat(format!(
            "{} is closed, so it cannot take a seat. Nothing was changed.",
            s.key
        )));
    }
    let agent: Option<String> = sqlx::query_scalar(
        "SELECT status FROM agents WHERE id=$1::text::uuid AND company_id=$2::text::uuid",
    )
    .bind(&s.agent)
    .bind(company)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    match agent.as_deref() {
        None => Err(invalid_seat(
            "That AI employee is not in this company. Nothing was changed.",
        )),
        Some("retired") => Err(invalid_seat(
            "That AI employee is retired and cannot hold a seat. Nothing was changed.",
        )),
        Some(_) => Ok(task.try_get("id")?),
    }
}

async fn insert_seat(
    ctx: &mut TenantScope,
    team: &str,
    draft: &str,
    task: &str,
    s: &SeatInput,
) -> Result<String, Problem> {
    Ok(sqlx::query_scalar(
        "INSERT INTO team_seats (tenant_id, company_id, project_id, team_id, draft_id, assignment_key,
            task_id, agent_id, role, created_by)
         SELECT t.tenant_id, t.company_id, t.project_id, t.id, t.draft_id, $3, $4::text::uuid,
            $5::text::uuid, $6, auth.current_user_id()
           FROM teams t WHERE t.id=$1::text::uuid AND t.draft_id=$2::text::uuid
         RETURNING id::text",
    )
    .bind(team)
    .bind(draft)
    .bind(&s.key)
    .bind(task)
    .bind(&s.agent)
    .bind(s.role)
    .fetch_one(&mut *ctx.tx)
    .await?)
}

async fn record(
    ctx: &mut TenantScope,
    id: &RequestId,
    team: &str,
    revision: i32,
    action: &str,
    event: &str,
    metadata: Value,
) -> Result<(), Problem> {
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: team,
        kind: "team",
        version: revision,
    }
    .record(
        &mut ctx.tx,
        action,
        event,
        metadata.clone(),
        json!({"teamId": team, "rosterRevision": revision, "detail": metadata}),
    )
    .await
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(objective): Path<String>,
    req: Request,
) -> Response {
    create_inner(&app, &id, objective, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn create_inner(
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
    let name = input::text(body.get("name"), "name", 1, 200, &mut errors)
        .unwrap_or_default()
        .to_owned();
    if body.get("workspace").and_then(Value::as_str) != Some("task_records") {
        errors.push(issue(
            "workspace",
            "Expected task_records: members share task records and pinned attachments",
        ));
    }
    let mut seats = vec![];
    match body.get("seats").and_then(Value::as_array) {
        Some(list) if (1..=SEATS_MAX).contains(&list.len()) => {
            for (i, s) in list.iter().enumerate() {
                if let Some(s) = seat_input(s, &format!("seats.{i}."), true, &mut errors) {
                    seats.push(s);
                }
            }
        }
        _ => errors.push(issue(
            "seats",
            &format!("Expected 1 to {SEATS_MAX} seats"),
        )),
    }
    if errors.is_empty() {
        if seats.iter().filter(|s| s.role == "leader").count() != 1 {
            errors.push(issue("seats", "Name exactly one leader seat"));
        }
        let mut keys: Vec<&str> = seats.iter().map(|s| s.key.as_str()).collect();
        keys.sort_unstable();
        if keys.windows(2).any(|w| w[0] == w[1]) {
            errors.push(issue(
                "seats",
                "Each assignment takes one seat; give the same employee another assignment for a second seat",
            ));
        }
    }
    input::check_keys(
        body,
        &["draftId", "clientRequestId", "name", "workspace", "seats"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (draft, company, _) = applied_plan(&mut ctx.tx, &objective, Some(&draft))
        .await?
        .ok_or(Problem::MissingDetail(
            "That plan is not an applied plan of this objective.",
        ))?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('team_plan:' || $1, 0))")
        .bind(&draft)
        .execute(&mut *ctx.tx)
        .await?;
    let request = sha256(
        &json!(["team v1", draft, name, "task_records",
            seats.iter().map(|s| json!([s.key, s.agent, s.role])).collect::<Vec<_>>()])
        .to_string(),
    );
    let previous: Option<(String, String)> = sqlx::query_as(
        "SELECT id::text, request_digest FROM teams
          WHERE objective_id=$1::text::uuid AND client_request_id=$2",
    )
    .bind(&objective)
    .bind(&client)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((team, stored)) = previous {
        if stored != request {
            return Err(coded(
                "team_key_reused",
                "This client request id already set up a different team; nothing was changed. Use a new id for a new team.",
            ));
        }
        let dto = read::team(&mut ctx, &team).await?;
        ctx.tx.commit().await?;
        return Ok((StatusCode::OK, Entity(dto)).into_response());
    }
    let taken: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM teams WHERE draft_id=$1::text::uuid AND status='active')",
    )
    .bind(&draft)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if taken {
        return Err(coded(
            "team_plan_taken",
            "This applied plan already has an active team. Open it to change its seats. Nothing was created.",
        ));
    }
    let leader = seats
        .iter()
        .position(|s| s.role == "leader")
        .ok_or(Problem::Internal)?;
    seats.swap(0, leader);
    let mut tasks = Vec::with_capacity(seats.len());
    for s in &seats {
        tasks.push(resolve_seat(&mut ctx, &draft, &company, s).await?);
    }
    let authority = matches!(ctx.role.as_str(), "owner" | "admin")
        || sqlx::query_scalar::<_, bool>("SELECT team_mail_steward(auth.current_tenant_id(), $1::text::uuid)")
            .bind(&tasks[0])
            .fetch_one(&mut *ctx.tx)
            .await?;
    if !authority {
        return Err(forbidden(
            "team_roster_authority_required",
            "Only an owner, an admin, or a person who acts for the chosen leader assignment sets up this team. Nothing was created.",
        ));
    }
    let team: String = sqlx::query_scalar(
        "INSERT INTO teams (tenant_id, company_id, project_id, objective_id, draft_id, name, workspace,
            client_request_id, request_digest, created_by)
         SELECT d.tenant_id, d.company_id, d.project_id, d.objective_id, d.id, $2, 'task_records', $3, $4,
            auth.current_user_id()
           FROM plan_drafts d WHERE d.id=$1::text::uuid
         RETURNING id::text",
    )
    .bind(&draft)
    .bind(&name)
    .bind(&client)
    .bind(&request)
    .fetch_one(&mut *ctx.tx)
    .await?;
    for (s, task) in seats.iter().zip(&tasks) {
        insert_seat(&mut ctx, &team, &draft, task, s).await?;
    }
    record(
        &mut ctx,
        id,
        &team,
        1,
        "team.created",
        "TeamCreated",
        json!({"draftId": draft, "seats": seats.len()}),
    )
    .await?;
    let dto = read::team(&mut ctx, &team).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}

/// The caller's scope, the team (locked after an authority check) and the revision the edit was
/// made against: (draft, company, current revision).
async fn open_team(
    ctx: &mut TenantScope,
    team: &str,
    expected: i64,
) -> Result<(String, String, i32), Problem> {
    let row = sqlx::query(
        "SELECT draft_id::text AS draft, company_id::text AS company, status, roster_revision,
                team_roster_authority(tenant_id, id) AS roster
           FROM teams WHERE id=$1::text::uuid",
    )
    .bind(team)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    if !row.try_get::<bool, _>("roster")? {
        return Err(roster_required());
    }
    sqlx::query("SELECT 1 FROM teams WHERE id=$1::text::uuid FOR UPDATE")
        .bind(team)
        .execute(&mut *ctx.tx)
        .await?;
    let (status, revision): (String, i32) =
        sqlx::query_as("SELECT status, roster_revision FROM teams WHERE id=$1::text::uuid")
            .bind(team)
            .fetch_one(&mut *ctx.tx)
            .await?;
    if status != "active" {
        return Err(coded(
            "team_closed",
            "This team was closed; its seats no longer change. Nothing was changed.",
        ));
    }
    if i64::from(revision) != expected {
        return Err(stale(revision));
    }
    Ok((row.try_get("draft")?, row.try_get("company")?, revision))
}

async fn bump(ctx: &mut TenantScope, team: &str) -> Result<i32, Problem> {
    Ok(sqlx::query_scalar(
        "UPDATE teams SET roster_revision = roster_revision + 1 WHERE id=$1::text::uuid
         RETURNING roster_revision",
    )
    .bind(team)
    .fetch_one(&mut *ctx.tx)
    .await?)
}

macro_rules! handler {
    ($name:ident, $inner:ident, $path:ty) => {
        pub(super) async fn $name(
            State(app): State<App>,
            Extension(id): Extension<RequestId>,
            Path(key): Path<$path>,
            req: Request,
        ) -> Response {
            $inner(&app, &id, key, req)
                .await
                .unwrap_or_else(|e| e.response(&id))
        }
    };
}
handler!(update, update_inner, String);
handler!(add_seat, add_seat_inner, String);
handler!(update_seat, update_seat_inner, (String, String));

async fn update_inner(
    app: &App,
    id: &RequestId,
    team: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let team = uuid_param("teamId", &team)?;
    let expected = write::expected(req.headers())?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let name = match body.get("name") {
        None => None,
        v => input::text(v, "name", 1, 200, &mut errors).map(str::to_owned),
    };
    let close = match body.get("status") {
        None => false,
        Some(Value::String(s)) if s == "closed" => true,
        Some(_) => {
            errors.push(issue("status", "Expected closed"));
            false
        }
    };
    if name.is_none() && !close {
        errors.push(issue("(body)", "Expected name or status"));
    }
    input::check_keys(body, &["name", "status"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    open_team(&mut ctx, &team, expected).await?;
    let revision: i32 = sqlx::query_scalar(
        "UPDATE teams SET roster_revision = roster_revision + 1, name = coalesce($2, name),
            status = CASE WHEN $3 THEN 'closed' ELSE status END,
            closed_by = CASE WHEN $3 THEN auth.current_user_id() ELSE closed_by END,
            closed_at = CASE WHEN $3 THEN clock_timestamp() ELSE closed_at END
          WHERE id=$1::text::uuid RETURNING roster_revision",
    )
    .bind(&team)
    .bind(&name)
    .bind(close)
    .fetch_one(&mut *ctx.tx)
    .await?;
    record(
        &mut ctx,
        id,
        &team,
        revision,
        if close { "team.closed" } else { "team.updated" },
        if close { "TeamClosed" } else { "TeamUpdated" },
        json!({"renamed": name.is_some(), "closed": close}),
    )
    .await?;
    let dto = read::team(&mut ctx, &team).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::OK, Entity(dto)).into_response())
}

async fn add_seat_inner(
    app: &App,
    id: &RequestId,
    team: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let team = uuid_param("teamId", &team)?;
    let expected = write::expected(req.headers())?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let s = seat_input(&Value::Object(body.clone()), "", false, &mut errors);
    let s = match s {
        Some(s) if errors.is_empty() => s,
        _ => return Err(input::invalid(errors)),
    };
    let (draft, company, _) = open_team(&mut ctx, &team, expected).await?;
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM team_seats WHERE team_id=$1::text::uuid AND state <> 'removed'",
    )
    .bind(&team)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if count as usize >= SEATS_MAX {
        return Err(invalid_seat(format!(
            "A team holds at most {SEATS_MAX} seats. Nothing was changed."
        )));
    }
    let seated: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM team_seats WHERE team_id=$1::text::uuid AND assignment_key=$2
                          AND state <> 'removed')",
    )
    .bind(&team)
    .bind(&s.key)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if seated {
        return Err(invalid_seat(format!(
            "{} already has a seat; give the employee another assignment for a second seat. Nothing was changed.",
            s.key
        )));
    }
    let task = resolve_seat(&mut ctx, &draft, &company, &s).await?;
    let revision = bump(&mut ctx, &team).await?;
    let seat = insert_seat(&mut ctx, &team, &draft, &task, &s).await?;
    record(
        &mut ctx,
        id,
        &team,
        revision,
        "team.seat_added",
        "TeamSeatAdded",
        json!({"seatId": seat, "assignmentKey": s.key, "agentId": s.agent}),
    )
    .await?;
    let dto = read::team(&mut ctx, &team).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}

struct SeatChange {
    agent: Option<String>,
    leader: bool,
    removed: bool,
}

fn seat_change(body: &Map<String, Value>, errors: &mut Vec<Value>) -> SeatChange {
    let agent = match body.get("agentId") {
        None => None,
        Some(Value::String(s)) if valid_dto_uuid(s) => Some(s.to_ascii_lowercase()),
        Some(_) => {
            errors.push(issue("agentId", "Invalid UUID"));
            None
        }
    };
    let leader = match body.get("role") {
        None => false,
        Some(Value::String(s)) if s == "leader" => true,
        Some(_) => {
            errors.push(issue(
                "role",
                "Expected leader: promote another seat to change the leader",
            ));
            false
        }
    };
    let removed = match body.get("removed") {
        None => false,
        Some(Value::Bool(true)) => true,
        Some(_) => {
            errors.push(issue("removed", "Expected true"));
            false
        }
    };
    if agent.is_none() && !leader && !removed && errors.is_empty() {
        errors.push(issue("(body)", "Expected agentId, role or removed"));
    }
    if removed && (agent.is_some() || leader) {
        errors.push(issue("removed", "Remove a seat on its own"));
    }
    input::check_keys(body, &["agentId", "role", "removed"], errors);
    SeatChange {
        agent,
        leader,
        removed,
    }
}

async fn update_seat_inner(
    app: &App,
    id: &RequestId,
    (team, seat): (String, String),
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let team = uuid_param("teamId", &team)?;
    let seat = uuid_param("seatId", &seat)?;
    let expected = write::expected(req.headers())?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let c = seat_change(body, &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let row = sqlx::query(
        "SELECT task_id::text AS task, role, state, assignment_key, agent_id::text AS agent
           FROM team_seats WHERE id=$1::text::uuid AND team_id=$2::text::uuid",
    )
    .bind(&seat)
    .bind(&team)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let (draft, company, _) = open_team(&mut ctx, &team, expected).await?;
    // The revision advances before the seats change, while the editor's authority still holds.
    let revision = bump(&mut ctx, &team).await?;
    let task: String = row.try_get("task")?;
    hold_task(&mut ctx.tx, &task).await?;
    let role: String = row.try_get("role")?;
    let state: String = row.try_get("state")?;
    let key: String = row.try_get("assignment_key")?;
    if state == "removed" {
        return Err(invalid_seat(
            "This seat was removed; it no longer changes. Nothing was changed.",
        ));
    }
    if c.removed && role == "leader" {
        return Err(invalid_seat(
            "A team always has a leader: promote another seat before removing this one. Nothing was changed.",
        ));
    }
    let mut action = "team.seat_updated";
    let mut event = "TeamSeatUpdated";
    if c.removed {
        sqlx::query(
            "UPDATE team_seats SET state='removed', removed_by=auth.current_user_id(),
                removed_at=clock_timestamp(),
                paused_by=NULL, paused_at=NULL
              WHERE id=$1::text::uuid",
        )
        .bind(&seat)
        .execute(&mut *ctx.tx)
        .await?;
        action = "team.seat_removed";
        event = "TeamSeatRemoved";
    }
    if let Some(agent) = &c.agent
        && *agent != row.try_get::<String, _>("agent")?
    {
        resolve_seat(
            &mut ctx,
            &draft,
            &company,
            &SeatInput {
                key: key.clone(),
                agent: agent.clone(),
                role: "member",
            },
        )
        .await?;
        // A new employee starts the seat's next reasoning generation: the previous employee's runs
        // for this seat are fenced, while their transcript, mail and receipts stay.
        sqlx::query(
            "UPDATE team_seats SET agent_id=$2::text::uuid, reasoning_generation=reasoning_generation+1,
                generation_started_at=greatest(clock_timestamp(), generation_started_at + interval '1 microsecond')
              WHERE id=$1::text::uuid",
        )
        .bind(&seat)
        .bind(agent)
        .execute(&mut *ctx.tx)
        .await?;
    }
    if c.leader && role != "leader" {
        // Seat the new leader first, then make the previous leader a member; exactly one leader
        // is checked at commit.
        sqlx::query("UPDATE team_seats SET role='leader' WHERE id=$1::text::uuid")
            .bind(&seat)
            .execute(&mut *ctx.tx)
            .await?;
        sqlx::query(
            "UPDATE team_seats SET role='member' WHERE team_id=$1::text::uuid AND role='leader'
               AND state <> 'removed' AND id <> $2::text::uuid",
        )
        .bind(&team)
        .bind(&seat)
        .execute(&mut *ctx.tx)
        .await?;
    }
    record(
        &mut ctx,
        id,
        &team,
        revision,
        action,
        event,
        json!({"seatId": seat, "assignmentKey": key, "agentChanged": c.agent.is_some(),
            "promoted": c.leader, "removed": c.removed}),
    )
    .await?;
    let dto = read::team(&mut ctx, &team).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::OK, Entity(dto)).into_response())
}
