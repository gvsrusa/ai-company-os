//! `POST /v1/teams/{team_id}/seats/{seat_id}/controls` (If-Match: the seat's version): wake,
//! retry, pause, resume or reset one seat. A person controls a seat when they are an owner or
//! admin, act for the team's leader, or act for the seat's own assignment, with a writing role;
//! wake and retry also need `run.start`. The client request id makes a control idempotent per
//! seat: the same request returns its receipt (200), another under the same id is refused.
//!
//! - `pause` holds back new work for the seat's assignment (wake, retry and delegation admission);
//!   work in flight finishes and reservations stay for settlement. `resume` lifts it.
//! - `reset` starts the seat's next reasoning generation. Earlier runs of the seat are fenced by
//!   `team_seat_fence()` (their late tools and callbacks have no effect); the transcript, mail,
//!   receipts and run evidence stay attributable to the generation that produced them.
//! - `wake` (no run in the current generation) and `retry` (after an observed failure or stop)
//!   start the next run of the assignment by the seat's employee through the ordinary start path,
//!   which re-checks company admission, readiness, policy and spend. Nothing is recorded when the
//!   start is refused. A lost heartbeat is not a failure: a silent seat is reset, then woken.
use super::{client_id, coded, forbidden, hold_task, read, scope, sha256, uuid_param, Viewer};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{TenantScope, change::Change, dispatch, input, tasks, write},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

const KINDS: [&str; 5] = ["wake", "retry", "pause", "resume", "reset"];

pub(super) async fn control(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((team, seat)): Path<(String, String)>,
    req: Request,
) -> Response {
    control_inner(&app, &id, team, seat, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

/// Why a control is not offered for the seat as it stands.
fn unavailable(kind: &str, state: &str, execution: &str, team_active: bool) -> String {
    let why = if !team_active {
        "this team was closed".to_owned()
    } else if state == "removed" {
        "this seat was removed".to_owned()
    } else {
        match (kind, state, execution) {
            ("pause", "paused", _) => "this seat is already paused".to_owned(),
            ("resume", "active", _) => "this seat is not paused".to_owned(),
            ("wake" | "retry", "paused", _) => "this seat is paused; resume it first".to_owned(),
            ("wake", _, "dormant") => {
                "its run has sent no heartbeat, and no failure was observed; reset its reasoning context to fence that run, then wake it"
                    .to_owned()
            }
            ("wake", _, e) => format!(
                "wake starts a run only when the seat has none in its current generation; it is {e}"
            ),
            ("retry", _, e) => format!("retry follows an observed failure or stop; it is {e}"),
            _ => "you may not start runs".to_owned(),
        }
    };
    format!("You can't {kind} this seat: {why}. Nothing was changed.")
}

async fn receipt(ctx: &mut TenantScope, control: &str, team_active: bool) -> Result<Value, Problem> {
    let r = sqlx::query(
        r#"SELECT id::text, team_id::text, seat_id::text, kind, client_request_id, generation_before,
                  generation_after, superseded_run_id::text, started_run_id::text, note,
                  requested_by::text,
                  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
             FROM team_seat_controls WHERE id=$1::text::uuid"#,
    )
    .bind(control)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let seat: String = r.try_get("seat_id")?;
    let team: String = r.try_get("team_id")?;
    let v = Viewer { role: &ctx.role };
    let seat_dto = read::seats(&mut ctx.tx, &team, team_active, Some(&seat), &v)
        .await?
        .pop()
        .ok_or(Problem::Internal)?;
    Ok(json!({
        "id": r.try_get::<&str,_>("id")?,
        "teamId": team,
        "seatId": seat,
        "kind": r.try_get::<&str,_>("kind")?,
        "clientRequestId": r.try_get::<&str,_>("client_request_id")?,
        "generationBefore": r.try_get::<i32,_>("generation_before")?,
        "generationAfter": r.try_get::<i32,_>("generation_after")?,
        "supersededRunId": r.try_get::<Option<&str>,_>("superseded_run_id")?,
        "startedRunId": r.try_get::<Option<&str>,_>("started_run_id")?,
        "note": r.try_get::<Option<&str>,_>("note")?,
        "requestedBy": r.try_get::<&str,_>("requested_by")?,
        "createdAt": r.try_get::<&str,_>("created_at")?,
        "seat": seat_dto,
    }))
}

async fn control_inner(
    app: &App,
    id: &RequestId,
    team: String,
    seat: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let team = uuid_param("teamId", &team)?;
    let seat = uuid_param("seatId", &seat)?;
    let expected = write::expected(req.headers())?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let kind = match body.get("kind").and_then(Value::as_str) {
        Some(k) if KINDS.contains(&k) => k.to_owned(),
        _ => {
            errors.push(issue("kind", "Expected wake, retry, pause, resume or reset"));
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
    let note = match body.get("note") {
        None | Some(Value::Null) => None,
        v => input::text(v, "note", 1, 1000, &mut errors).map(str::to_owned),
    };
    input::check_keys(body, &["kind", "clientRequestId", "note"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let row = sqlx::query(
        "SELECT s.task_id::text AS task, s.agent_id::text AS agent, t.status AS team_status,
                (team_roster_authority(s.tenant_id, s.team_id) OR team_mail_steward(s.tenant_id, s.task_id)) AS acts
           FROM team_seats s JOIN teams t ON t.tenant_id=s.tenant_id AND t.id=s.team_id
          WHERE s.id=$1::text::uuid AND s.team_id=$2::text::uuid",
    )
    .bind(&seat)
    .bind(&team)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let starts = matches!(kind.as_str(), "wake" | "retry");
    if !row.try_get::<bool, _>("acts")? || (starts && !aicos_authz::can(&ctx.role, "run.start")) {
        return Err(forbidden(
            "team_seat_control_forbidden",
            "Only an owner, an admin, or a person who acts for the team's leader or this seat's assignment controls this seat. Nothing was changed.",
        ));
    }
    let task: String = row.try_get("task")?;
    let agent: String = row.try_get("agent")?;
    let team_active = row.try_get::<&str, _>("team_status")? == "active";
    hold_task(&mut ctx.tx, &task).await?;
    let request = sha256(&json!(["team-seat-control v1", kind, note]).to_string());
    let previous: Option<(String, String)> = sqlx::query_as(
        "SELECT id::text, request_digest FROM team_seat_controls
          WHERE seat_id=$1::text::uuid AND client_request_id=$2",
    )
    .bind(&seat)
    .bind(&client)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((control, stored)) = previous {
        if stored != request {
            return Err(coded(
                "team_key_reused",
                "This client request id was already used for a different control of this seat; nothing was changed. Use a new id.",
            ));
        }
        let dto = receipt(&mut ctx, &control, team_active).await?;
        ctx.tx.commit().await?;
        return Ok((StatusCode::OK, Entity(dto)).into_response());
    }
    let v = Viewer { role: &ctx.role };
    let s = read::seats(&mut ctx.tx, &team, team_active, Some(&seat), &v)
        .await?
        .pop()
        .ok_or(Problem::Missing)?;
    let allowed = s["allowedControls"]
        .as_array()
        .is_some_and(|l| l.iter().any(|k| k == kind.as_str()));
    if !allowed {
        return Err(coded(
            "team_seat_control_unavailable",
            unavailable(
                &kind,
                s["state"].as_str().unwrap_or_default(),
                s["execution"].as_str().unwrap_or_default(),
                team_active,
            ),
        ));
    }
    let version = s["version"].as_i64().unwrap_or(0);
    if version != expected {
        return Err(Problem::PreconditionFailed(
            "This seat changed since you read it; reload and decide again.",
            Some(version as i32),
        ));
    }
    let generation = s["reasoningGeneration"].as_i64().unwrap_or(1) as i32;
    let live_run = matches!(s["run"]["state"].as_str(), Some("queued" | "running"))
        .then(|| s["run"]["id"].as_str().map(str::to_owned))
        .flatten();
    let control = uuid::Uuid::new_v4().to_string();
    let mut superseded = None;
    let mut started = None;
    match kind.as_str() {
        "pause" => {
            sqlx::query(
                "UPDATE team_seats SET state='paused', paused_by=auth.current_user_id(),
                    paused_at=clock_timestamp(), last_control_id=$2::text::uuid WHERE id=$1::text::uuid",
            )
            .bind(&seat)
            .bind(&control)
            .execute(&mut *ctx.tx)
            .await?;
        }
        "resume" => {
            sqlx::query(
                "UPDATE team_seats SET state='active', paused_by=NULL, paused_at=NULL,
                    last_control_id=$2::text::uuid WHERE id=$1::text::uuid",
            )
            .bind(&seat)
            .bind(&control)
            .execute(&mut *ctx.tx)
            .await?;
        }
        "reset" => {
            superseded = live_run;
            sqlx::query(
                "UPDATE team_seats SET reasoning_generation=reasoning_generation+1,
                    generation_started_at=greatest(clock_timestamp(), generation_started_at + interval '1 microsecond'),
                    last_control_id=$2::text::uuid WHERE id=$1::text::uuid",
            )
            .bind(&seat)
            .bind(&control)
            .execute(&mut *ctx.tx)
            .await?;
        }
        _ => {
            if app.work_key.is_none() {
                return Err(Problem::NotReadyDetail(
                    "The worker envelope signing key is not configured on this deployment.".into(),
                ));
            }
            // The ordinary start path: company admission, readiness, policy and spend are
            // re-checked now; a refusal records nothing.
            let run = tasks::start_plan_task(
                app,
                &mut ctx,
                id,
                &task,
                &json!({"agentId": agent}),
                None,
            )
            .await?;
            started = Some(run["id"].as_str().ok_or(Problem::Internal)?.to_owned());
            sqlx::query("UPDATE team_seats SET last_control_id=$2::text::uuid WHERE id=$1::text::uuid")
                .bind(&seat)
                .bind(&control)
                .execute(&mut *ctx.tx)
                .await?;
        }
    }
    let after = if kind == "reset" {
        generation + 1
    } else {
        generation
    };
    sqlx::query(
        "INSERT INTO team_seat_controls (id, tenant_id, company_id, team_id, seat_id, kind,
            client_request_id, request_digest, generation_before, generation_after, superseded_run_id,
            started_run_id, note, requested_by)
         SELECT $1::text::uuid, s.tenant_id, s.company_id, s.team_id, s.id, $3, $4, $5, $6, $7,
            $8::text::uuid, $9::text::uuid, $10, auth.current_user_id()
           FROM team_seats s WHERE s.id=$2::text::uuid",
    )
    .bind(&control)
    .bind(&seat)
    .bind(&kind)
    .bind(&client)
    .bind(&request)
    .bind(generation)
    .bind(after)
    .bind(&superseded)
    .bind(&started)
    .bind(&note)
    .execute(&mut *ctx.tx)
    .await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &seat,
        kind: "team_seat",
        version: (version + 1) as i32,
    }
    .record(
        &mut ctx.tx,
        &format!("team_seat.{kind}"),
        "TeamSeatControlled",
        json!({"controlId": control, "kind": kind, "generationBefore": generation,
            "generationAfter": after, "supersededRunId": superseded, "startedRunId": started}),
        json!({"teamId": team, "seatId": seat, "controlId": control, "kind": kind,
            "reasoningGeneration": after, "startedRunId": started}),
    )
    .await?;
    let dto = receipt(&mut ctx, &control, team_active).await?;
    ctx.tx.commit().await?;
    if let (Some(run), Some(key)) = (&started, app.work_key.as_deref()) {
        dispatch::Dispatcher {
            db: &app.db,
            execution: &app.execution,
            signing_key: key.as_bytes(),
        }
        .deliver(
            &Change {
                tenant: &ctx.tenant,
                user: &ctx.user,
                id,
                key: run,
                kind: "agent_run",
                version: 1,
            },
            None,
        )
        .await?;
    }
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}

#[cfg(test)]
mod tests {
    use super::unavailable;

    #[test]
    fn refusals_name_the_reason() {
        assert!(unavailable("wake", "active", "dormant", true).contains("no heartbeat"));
        assert!(unavailable("wake", "active", "working", true).contains("it is working"));
        assert!(unavailable("retry", "active", "idle", true).contains("observed failure"));
        assert!(unavailable("pause", "paused", "idle", true).contains("already paused"));
        assert!(unavailable("reset", "removed", "idle", true).contains("removed"));
        assert!(unavailable("reset", "active", "idle", false).contains("closed"));
    }
}
