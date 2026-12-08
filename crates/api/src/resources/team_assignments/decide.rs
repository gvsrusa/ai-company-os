//! Deciding a delegation. Each transition names the generation it was decided against
//! (`If-Match`); a decision already taken returns the delegation as it stands (200), so a retry
//! after a lost reply changes nothing.
//!
//! - `POST /v1/team-assignments/{id}/review`: the parent sponsor, or an owner or admin, approves
//!   or rejects a proposal. Approval starts nothing and reserves nothing.
//! - `POST /v1/team-assignments/{id}/admission`: the separate admission decision. In one
//!   transaction it locks the parent mandate (blocking a concurrent revocation) and the
//!   delegation, re-derives the parent envelope's remaining headroom and reserves the child's cap.
//! - `POST /v1/team-assignments/{id}/removal`: ends the delegation; its child run is fenced.
//! - `POST /v1/team-assignments/{id}/child-run`: a steward of the child binds exactly one run of
//!   the child assignment started after admission.
//! - `POST /v1/objectives/{objective_id}/team-assignments/reconciliation`: after a parent stop,
//!   expiry or finished runs, ends every open delegation of a leader with its reason and settles
//!   every ended admission: consumed spend, and what remains held or ambiguous (an unknown
//!   external outcome stays charged, never released).
use super::{
    Bound, Filter, Viewer, applied_plan, authority_required, bound, coded, delegations, forbidden,
    one, plan_key, scope, uuid_param,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{TenantScope, change::Change, input, valid_dto_uuid, write},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

macro_rules! handler {
    ($name:ident, $inner:ident) => {
        pub(super) async fn $name(
            State(app): State<App>,
            Extension(id): Extension<RequestId>,
            Path(key): Path<String>,
            req: Request,
        ) -> Response {
            $inner(&app, &id, key, req)
                .await
                .unwrap_or_else(|e| e.response(&id))
        }
    };
}
handler!(review, review_inner);
handler!(admit, admit_inner);
handler!(remove, remove_inner);
handler!(bind, bind_inner);
handler!(reconcile, reconcile_inner);

fn state_conflict(detail: &str) -> Problem {
    coded("team_assignment_state_conflict", detail)
}

fn stale(current: i32) -> Problem {
    Problem::PreconditionFailed(
        "This delegation changed since you read it; reload and decide again.",
        Some(current),
    )
}

/// The caller's scope, the delegation id and the generation the decision was made against.
async fn open(
    app: &App,
    headers: &HeaderMap,
    key: &str,
) -> Result<(TenantScope, String, i64), Problem> {
    let ctx = scope(app, headers, None, "task.write").await?;
    let key = uuid_param("assignmentId", key)?;
    let expected = write::expected(headers)?;
    Ok((ctx, key, expected))
}

/// The delegation's parent mandate and sponsor, after locking the parent (advisory lock, then
/// the mandate row) and the delegation row, in that order.
async fn lock(ctx: &mut TenantScope, key: &str) -> Result<(String, String), Problem> {
    let (mandate, sponsor): (String, String) = sqlx::query_as(
        "SELECT parent_mandate_id::text, sponsor_id::text FROM team_assignments WHERE id=$1::text::uuid",
    )
    .bind(key)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    if !(ctx.user == sponsor || matches!(ctx.role.as_str(), "owner" | "admin")) {
        return Err(authority_required());
    }
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('team_assignment_parent:' || $1, 0))",
    )
    .bind(&mandate)
    .execute(&mut *ctx.tx)
    .await?;
    sqlx::query("SELECT 1 FROM run_mandates WHERE id=$1::text::uuid FOR UPDATE")
        .bind(&mandate)
        .execute(&mut *ctx.tx)
        .await?;
    sqlx::query("SELECT 1 FROM team_assignments WHERE id=$1::text::uuid FOR UPDATE")
        .bind(key)
        .execute(&mut *ctx.tx)
        .await?;
    Ok((mandate, sponsor))
}

/// The delegation as the caller now reads it, after locking.
async fn current(ctx: &mut TenantScope, key: &str) -> Result<Value, Problem> {
    let v = Viewer {
        user: &ctx.user,
        role: &ctx.role,
    };
    Ok(one(&mut ctx.tx, key, &v).await?.dto)
}

async fn done(
    mut ctx: TenantScope,
    id: &RequestId,
    key: &str,
    action: &str,
    event: &str,
    metadata: Value,
) -> Result<Response, Problem> {
    let dto = current(&mut ctx, key).await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key,
        kind: "team_assignment",
        version: dto["generation"].as_i64().unwrap_or(1) as i32,
    }
    .record(
        &mut ctx.tx,
        action,
        event,
        metadata,
        json!({"assignmentId":key,"objectiveId":dto["objectiveId"],"draftId":dto["draftId"],
            "generation":dto["generation"]}),
    )
    .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::OK, Entity(dto)).into_response())
}

fn note(
    body: &serde_json::Map<String, Value>,
    key: &str,
    errors: &mut Vec<Value>,
) -> Option<String> {
    match body.get(key) {
        None | Some(Value::Null) => None,
        v => input::text(v, key, 1, 1000, errors).map(str::to_owned),
    }
}

async fn review_inner(
    app: &App,
    id: &RequestId,
    key: String,
    req: Request,
) -> Result<Response, Problem> {
    let (mut ctx, key, expected) = open(app, req.headers(), &key).await?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let decision = match body.get("decision").and_then(Value::as_str) {
        Some(d @ ("approve" | "reject")) => d,
        _ => {
            errors.push(issue("decision", "Expected approve or reject"));
            ""
        }
    };
    let text = note(body, "note", &mut errors);
    input::check_keys(body, &["decision", "note"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    lock(&mut ctx, &key).await?;
    let d = current(&mut ctx, &key).await?;
    let target = if decision == "approve" {
        "approved"
    } else {
        "rejected"
    };
    if d["status"] == target {
        ctx.tx.commit().await?;
        return Ok((StatusCode::OK, Entity(d)).into_response());
    }
    if d["status"] != "proposed" {
        return Err(state_conflict(
            "Only a proposal is approved or rejected; this delegation was already decided. Nothing was changed.",
        ));
    }
    let generation = d["generation"].as_i64().unwrap_or(0);
    if generation != expected {
        return Err(stale(generation as i32));
    }
    if target == "approved" && (d["parent"]["active"] != true || d["outcome"] == "expired") {
        return Err(coded(
            "team_assignment_parent_inactive",
            "The parent mandate stopped or the delegation expired, so it can no longer be approved. Nothing was changed.",
        ));
    }
    sqlx::query(
        "UPDATE team_assignments SET status=$2, reviewed_by=auth.current_user_id(),
            reviewed_at=clock_timestamp(), review_note=$3 WHERE id=$1::text::uuid",
    )
    .bind(&key)
    .bind(target)
    .bind(&text)
    .execute(&mut *ctx.tx)
    .await?;
    done(
        ctx,
        id,
        &key,
        &format!("team_assignment.{target}"),
        if target == "approved" {
            "TeamAssignmentApproved"
        } else {
            "TeamAssignmentRejected"
        },
        json!({"decision":target}),
    )
    .await
}

async fn admit_inner(
    app: &App,
    id: &RequestId,
    key: String,
    req: Request,
) -> Result<Response, Problem> {
    let (mut ctx, key, expected) = open(app, req.headers(), &key).await?;
    if let Ok(body) = input::object(&req) {
        let mut errors = vec![];
        input::check_keys(body, &[], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
    }
    let (mandate, _) = lock(&mut ctx, &key).await?;
    let d = current(&mut ctx, &key).await?;
    // A duplicate admission (a retry, or a second delivery of the same decision) admits nothing
    // more: one child per authorized delegation.
    if d["status"] == "admitted" {
        ctx.tx.commit().await?;
        return Ok((StatusCode::OK, Entity(d)).into_response());
    }
    if d["status"] != "approved" {
        return Err(state_conflict(
            "Only an approved delegation is admitted; review the proposal first. Nothing was reserved.",
        ));
    }
    let generation = d["generation"].as_i64().unwrap_or(0);
    if generation != expected {
        return Err(stale(generation as i32));
    }
    if d["parent"]["active"] != true || d["outcome"] != "awaiting_admission" {
        return Err(coded(
            "team_assignment_parent_inactive",
            "The parent mandate stopped or the delegation expired. Nothing was reserved.",
        ));
    }
    // Cowork 17c: a paused team seat of the leader or child holds back admission.
    let key_of = |p: &str| d[p]["key"].as_str().unwrap_or_default();
    let task_of = |p: &str| d[p]["taskId"].as_str().unwrap_or_default();
    crate::resources::team_seats::admission_hold(
        &mut ctx.tx,
        d["draftId"].as_str().unwrap_or_default(),
        (key_of("leader"), task_of("leader")),
        (key_of("child"), task_of("child")),
    )
    .await?;
    let child = sqlx::query("SELECT t.state FROM tasks t WHERE t.id=$1::text::uuid")
        .bind(d["child"]["taskId"].as_str())
        .fetch_one(&mut *ctx.tx)
        .await?;
    if matches!(child.try_get::<&str, _>("state")?, "accepted" | "cancelled")
        || d["child"]["employee"].is_null()
    {
        return Err(coded(
            "team_assignment_child_unavailable",
            "The child assignment is closed or held by no AI employee, so no child can start. Nothing was reserved.",
        ));
    }
    let v = Viewer {
        user: &ctx.user,
        role: &ctx.role,
    };
    let b: Bound = bound(&mut ctx.tx, &mandate, Some(&key), &v).await?;
    let cap = d["capMicros"].as_i64().unwrap_or(i64::MAX);
    if cap > b.remaining() {
        return Err(Problem::CodedConflict(
            "team_assignment_headroom_exhausted",
            format!(
                "The parent envelope has {} micro-dollars left after its own spend and every other child's reservation; this child's cap is {cap}. Nothing was reserved.",
                b.remaining().max(0)
            ),
            None,
        ));
    }
    sqlx::query(
        "UPDATE team_assignments SET status='admitted', admitted_by=auth.current_user_id(),
            admitted_at=clock_timestamp(), reserved_micros=cap_micros WHERE id=$1::text::uuid",
    )
    .bind(&key)
    .execute(&mut *ctx.tx)
    .await?;
    done(
        ctx,
        id,
        &key,
        "team_assignment.admitted",
        "TeamAssignmentAdmitted",
        json!({"reservedMicros":cap,"parentMandateId":mandate}),
    )
    .await
}

async fn remove_inner(
    app: &App,
    id: &RequestId,
    key: String,
    req: Request,
) -> Result<Response, Problem> {
    let (mut ctx, key, expected) = open(app, req.headers(), &key).await?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let reason = input::text(body.get("reason"), "reason", 1, 1000, &mut errors)
        .unwrap_or_default()
        .to_owned();
    input::check_keys(body, &["reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    lock(&mut ctx, &key).await?;
    let d = current(&mut ctx, &key).await?;
    if d["status"] == "ended" && d["end"]["reason"] == "removed" {
        ctx.tx.commit().await?;
        return Ok((StatusCode::OK, Entity(d)).into_response());
    }
    if !matches!(
        d["status"].as_str(),
        Some("proposed" | "approved" | "admitted")
    ) {
        return Err(state_conflict(
            "This delegation is already closed. Nothing was changed.",
        ));
    }
    let generation = d["generation"].as_i64().unwrap_or(0);
    if generation != expected {
        return Err(stale(generation as i32));
    }
    sqlx::query(
        "UPDATE team_assignments SET status='ended', end_reason='removed', end_note=$2,
            ended_by=auth.current_user_id(), ended_at=clock_timestamp() WHERE id=$1::text::uuid",
    )
    .bind(&key)
    .bind(&reason)
    .execute(&mut *ctx.tx)
    .await?;
    done(
        ctx,
        id,
        &key,
        "team_assignment.removed",
        "TeamAssignmentRemoved",
        json!({"childRunId":d["run"]["id"]}),
    )
    .await
}

async fn bind_inner(
    app: &App,
    id: &RequestId,
    key: String,
    req: Request,
) -> Result<Response, Problem> {
    let (mut ctx, key, expected) = open(app, req.headers(), &key).await?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let run = match body.get("runId").and_then(Value::as_str) {
        Some(s) if valid_dto_uuid(s) => s.to_ascii_lowercase(),
        _ => {
            errors.push(issue("runId", "Invalid UUID"));
            String::new()
        }
    };
    input::check_keys(body, &["runId"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    // The row lock passes the update policy only for the parent sponsor, an owner or admin, or a
    // current steward of the child.
    let locked = sqlx::query("SELECT 1 FROM team_assignments WHERE id=$1::text::uuid FOR UPDATE")
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
    let d = current(&mut ctx, &key).await?;
    if locked.is_none() {
        return Err(forbidden(
            "team_assignment_child_steward_required",
            "Only a person who acts for the child assignment (or the parent sponsor) binds its run. Nothing was changed.",
        ));
    }
    if d["run"]["id"] == run.as_str() {
        ctx.tx.commit().await?;
        return Ok((StatusCode::OK, Entity(d)).into_response());
    }
    if d["status"] != "admitted" || !d["run"].is_null() || d["outcome"] != "awaiting_run" {
        return Err(state_conflict(
            "A child run is bound once, to an admitted delegation whose parent is still active. A message, an acknowledgement or an approval alone starts no child. Nothing was changed.",
        ));
    }
    let generation = d["generation"].as_i64().unwrap_or(0);
    if generation != expected {
        return Err(stale(generation as i32));
    }
    let eligible: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM agent_runs r JOIN team_assignments a ON a.tenant_id=r.tenant_id
            WHERE a.id=$1::text::uuid AND r.id=$2::text::uuid AND r.task_id=a.child_task_id
              AND r.review_of_run_id IS NULL AND r.created_at >= a.admitted_at
              AND NOT EXISTS (SELECT 1 FROM team_assignments b WHERE b.tenant_id=r.tenant_id AND b.child_run_id=r.id))",
    )
    .bind(&key)
    .bind(&run)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if !eligible {
        return Err(coded(
            "team_assignment_run_ineligible",
            "The run must be an implementing run of the child assignment, started after admission and bound to no other delegation. Nothing was changed.",
        ));
    }
    sqlx::query(
        "UPDATE team_assignments SET child_run_id=$2::text::uuid, bound_at=clock_timestamp()
          WHERE id=$1::text::uuid",
    )
    .bind(&key)
    .bind(&run)
    .execute(&mut *ctx.tx)
    .await?;
    done(
        ctx,
        id,
        &key,
        "team_assignment.run_bound",
        "TeamAssignmentRunBound",
        json!({"childRunId":run}),
    )
    .await
}

/// Why an open delegation ends at reconciliation, if it does.
fn closing(outcome: &str, status: &str) -> Option<&'static str> {
    match outcome {
        "parent_stopped" => Some("parent_stopped"),
        "expired" => Some("expired"),
        "succeeded" | "failed" if status == "admitted" => Some("run_finished"),
        _ => None,
    }
}

async fn reconcile_inner(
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
    input::check_keys(body, &["draftId", "leaderKey"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (draft, _, _) = applied_plan(&mut ctx.tx, &objective, Some(&draft))
        .await?
        .ok_or(Problem::MissingDetail(
            "That plan is not an applied plan of this objective.",
        ))?;
    let ids: Vec<(String, String)> = sqlx::query_as(
        "SELECT id::text, parent_mandate_id::text FROM team_assignments
          WHERE draft_id=$1::text::uuid AND leader_key=$2 ORDER BY created_at, id",
    )
    .bind(&draft)
    .bind(&leader)
    .fetch_all(&mut *ctx.tx)
    .await?;
    if ids.is_empty() {
        return Err(Problem::MissingDetail(
            "That leader has delegated no work in this plan.",
        ));
    }
    let mut mandates: Vec<&str> = ids.iter().map(|(_, m)| m.as_str()).collect();
    mandates.sort_unstable();
    mandates.dedup();
    for m in &mandates {
        sqlx::query(
            "SELECT pg_advisory_xact_lock(hashtextextended('team_assignment_parent:' || $1, 0))",
        )
        .bind(m)
        .execute(&mut *ctx.tx)
        .await?;
    }
    let mut reconciled = vec![];
    for (key, _) in &ids {
        let d = current(&mut ctx, key).await?;
        let sponsor = d["parent"]["sponsorId"].as_str().unwrap_or_default();
        if !(ctx.user == sponsor || matches!(ctx.role.as_str(), "owner" | "admin")) {
            return Err(authority_required());
        }
        let status = d["status"].as_str().unwrap_or_default().to_owned();
        let open = matches!(status.as_str(), "proposed" | "approved" | "admitted");
        let ends = if open {
            closing(d["outcome"].as_str().unwrap_or_default(), &status)
        } else {
            None
        };
        let admitted = !d["admission"].is_null();
        let unsettled =
            d["settlement"].is_null() && admitted && (ends.is_some() || status == "ended");
        if ends.is_none() && !unsettled {
            continue;
        }
        let spend = &d["spend"];
        let settled = spend["consumedMicros"].as_i64().unwrap_or(0);
        // What is still held, or whose external outcome is unknown, stays charged as ambiguous.
        let ambiguous = spend["outstandingMicros"].as_i64().unwrap_or(0)
            + spend["ambiguousMicros"].as_i64().unwrap_or(0);
        sqlx::query(
            "UPDATE team_assignments SET
                status = CASE WHEN $2::text IS NULL THEN status ELSE 'ended' END,
                end_reason = coalesce($2, end_reason),
                ended_by = CASE WHEN $2::text IS NULL THEN ended_by ELSE auth.current_user_id() END,
                ended_at = CASE WHEN $2::text IS NULL THEN ended_at ELSE clock_timestamp() END,
                settled_micros = CASE WHEN $3 THEN $4 ELSE settled_micros END,
                ambiguous_micros = CASE WHEN $3 THEN $5 ELSE ambiguous_micros END,
                settled_at = CASE WHEN $3 THEN clock_timestamp() ELSE settled_at END
              WHERE id=$1::text::uuid",
        )
        .bind(key)
        .bind(ends)
        .bind(unsettled)
        .bind(settled)
        .bind(ambiguous)
        .execute(&mut *ctx.tx)
        .await?;
        let after = current(&mut ctx, key).await?;
        let reserved = after["admission"]["reservedMicros"].as_i64().unwrap_or(0);
        reconciled.push(json!({
            "assignmentId": key,
            "outcome": after["outcome"],
            "endReason": after["end"]["reason"],
            "reservedMicros": reserved,
            "settledMicros": if unsettled { json!(settled) } else { after["settlement"]["settledMicros"].clone() },
            "ambiguousMicros": if unsettled { json!(ambiguous) } else { after["settlement"]["ambiguousMicros"].clone() },
            "releasedMicros": if admitted { (reserved - settled - ambiguous).max(0) } else { 0 },
            "disposition": if !admitted { "nothing_reserved" } else if ambiguous > 0 { "reconciliation_required" } else { "settled" },
        }));
    }
    let v = Viewer {
        user: &ctx.user,
        role: &ctx.role,
    };
    let list = delegations(
        &mut ctx.tx,
        Filter {
            draft: Some(&draft),
            leader: Some(&leader),
            ..Filter::default()
        },
        &v,
    )
    .await?;
    let mut parents = vec![];
    for m in &mandates {
        let b = bound(&mut ctx.tx, m, None, &v).await?;
        parents.push(json!({"mandateId": m, "envelopeMicros": b.envelope(),
            "parentSpentMicros": b.parent_spent, "childrenChargedMicros": b.children,
            "remainingMicros": b.remaining()}));
    }
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &draft,
        kind: "team_assignment",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "team_assignment.reconciled",
        "TeamAssignmentsReconciled",
        json!({"draftId":draft,"leaderKey":leader,"reconciled":reconciled.len()}),
        json!({"objectiveId":objective,"draftId":draft,"leaderKey":leader}),
    )
    .await?;
    let dto = json!({
        "objectiveId": objective,
        "draftId": draft,
        "leaderKey": leader,
        "reconciled": reconciled,
        "delegations": list.into_iter().map(|d| d.dto).collect::<Vec<_>>(),
        "parents": parents,
    });
    ctx.tx.commit().await?;
    Ok((StatusCode::OK, Entity(dto)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconciliation_ends_only_stopped_expired_or_finished_work() {
        assert_eq!(
            closing("parent_stopped", "admitted"),
            Some("parent_stopped")
        );
        assert_eq!(
            closing("parent_stopped", "proposed"),
            Some("parent_stopped")
        );
        assert_eq!(closing("expired", "approved"), Some("expired"));
        assert_eq!(closing("succeeded", "admitted"), Some("run_finished"));
        assert_eq!(closing("failed", "admitted"), Some("run_finished"));
        assert_eq!(closing("running", "admitted"), None);
        assert_eq!(closing("timeout", "admitted"), None);
        assert_eq!(closing("awaiting_review", "proposed"), None);
    }
}
