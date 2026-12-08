//! Selecting one result and stopping a group.
//!
//! - `POST /v1/comparison-groups/{group_id}/selection` (If-Match: group revision): an owner, an
//!   admin or the parent task's reviewer selects one ended attempt whose evidence they opened, by
//!   its terminal event and exact output digest (412 when the files are not the ones reviewed).
//!   The group row is locked, so of two concurrent selections exactly one commits; the other
//!   receives `comparison_already_selected` (or 412). A still-running other attempt is cancelled.
//!   The client request id makes a retried selection return the same group.
//! - `POST /v1/comparison-groups/{group_id}/stop` (If-Match): an eligible selector or the person
//!   who started the group stops it; its live attempt runs are cancelled and the comparison fence
//!   refuses every further effect, including publication of a selected result.
use super::{client_id, coded, digest, forbidden, label, read, scope, sha256, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{TenantScope, cancellation, change::Change, file_starts, input, write},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

struct Locked {
    task: String,
    status: String,
    revision: i32,
}

/// Locks the group row. Its update policy admits only selectors and the creator, so a group the
/// caller reads but cannot lock is refused with `denied` (403), and an unseen one is 404.
async fn lock(
    ctx: &mut TenantScope,
    group: &str,
    denied: impl FnOnce() -> Problem,
) -> Result<Locked, Problem> {
    let r = sqlx::query(
        "SELECT task_id::text, status, revision FROM comparison_groups WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(group)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some(r) = r else {
        let seen: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM comparison_groups WHERE id=$1::text::uuid)",
        )
        .bind(group)
        .fetch_one(&mut *ctx.tx)
        .await?;
        return Err(if seen { denied() } else { Problem::Missing });
    };
    Ok(Locked {
        task: r.try_get("task_id")?,
        status: r.try_get("status")?,
        revision: r.try_get("revision")?,
    })
}

fn not_selector() -> Problem {
    forbidden(
        "comparison_selector_required",
        "Only an owner, an admin or the task's reviewer selects a comparison result. Nothing was selected.",
    )
}

fn not_stopper() -> Problem {
    forbidden(
        "comparison_stop_forbidden",
        "Only an owner, an admin, the task's reviewer or the person who started this comparison stops it. Nothing was changed.",
    )
}

fn stopped() -> Problem {
    coded(
        "comparison_group_stopped",
        "This comparison was stopped; it admits no further selection or effect. Nothing was changed.",
    )
}

fn stale(current: i32) -> Problem {
    Problem::PreconditionFailed(
        "The comparison changed since you read it; reload it to see what changed, then decide again.",
        Some(current),
    )
}

/// Requests cancellation of each live attempt run of the group (except `keep`); returns them.
async fn cancel_live(
    ctx: &mut TenantScope,
    id: &RequestId,
    group: &str,
    keep: Option<&str>,
) -> Result<Vec<String>, Problem> {
    let runs: Vec<String> = sqlx::query_scalar(
        "SELECT a.run_id::text FROM comparison_attempts a JOIN agent_runs r ON r.id=a.run_id
          WHERE a.group_id=$1::text::uuid AND r.state IN ('queued','running')
            AND ($2::text IS NULL OR a.run_id <> $2::text::uuid) ORDER BY a.ordinal",
    )
    .bind(group)
    .bind(keep)
    .fetch_all(&mut *ctx.tx)
    .await?;
    for run in &runs {
        let change = Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key: run,
            kind: "agent_run",
            version: 1,
        };
        cancellation::request(&mut ctx.tx, &change).await?;
    }
    Ok(runs)
}

async fn deliver_cancellations(
    app: &App,
    tenant: &str,
    user: &str,
    id: &RequestId,
    runs: &[String],
) {
    for run in runs {
        let change = Change {
            tenant,
            user,
            id,
            key: run,
            kind: "agent_run",
            version: 1,
        };
        if cancellation::deliver(&app.db, &app.execution, &change, None)
            .await
            .is_err()
        {
            eprintln!("Cancellation for comparison run {run} remains available for recovery");
        }
    }
}

pub(super) async fn select(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(group): Path<String>,
    req: Request,
) -> Response {
    select_inner(&app, &id, group, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn select_inner(
    app: &App,
    id: &RequestId,
    group: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.read").await?;
    let group = uuid_param("groupId", &group)?;
    let expected = write::expected(req.headers())?;
    let body = input::object(&req)?;
    let mut errors = vec![];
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
    let attempt = match body.get("attemptId").and_then(Value::as_str) {
        Some(s) => match crate::http::parsed_uuid(s) {
            Some(u) => u.to_string(),
            None => {
                errors.push(issue("attemptId", "Invalid UUID"));
                String::new()
            }
        },
        None => {
            errors.push(issue("attemptId", "Invalid UUID"));
            String::new()
        }
    };
    let seq = match body.get("terminalSeq").and_then(Value::as_i64) {
        Some(v) if (0..=i64::from(i32::MAX)).contains(&v) => v as i32,
        _ => {
            errors.push(issue(
                "terminalSeq",
                "Expected the attempt's terminal event sequence",
            ));
            0
        }
    };
    let output = match body.get("outputDigest").and_then(Value::as_str) {
        Some(s) if digest(s) => s.to_owned(),
        _ => {
            errors.push(issue("outputDigest", "Expected sha256:<64 lowercase hex>"));
            String::new()
        }
    };
    let rationale = match body.get("rationale") {
        None | Some(Value::Null) => None,
        v => input::text(v, "rationale", 1, 2000, &mut errors).map(|s| s.trim().to_owned()),
    };
    input::check_keys(
        body,
        &[
            "clientRequestId",
            "attemptId",
            "terminalSeq",
            "outputDigest",
            "rationale",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let g = lock(&mut ctx, &group, not_selector).await?;
    let request = sha256(
        &json!([
            "comparison selection v1",
            group,
            attempt,
            seq,
            output,
            rationale
        ])
        .to_string(),
    );
    let existing: Option<(String, String, i16)> = sqlx::query_as(
        "SELECT s.client_request_id, s.request_digest, a.ordinal FROM comparison_selections s
           JOIN comparison_attempts a ON a.id=s.attempt_id WHERE s.group_id=$1::text::uuid",
    )
    .bind(&group)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    if let Some((key, stored, ordinal)) = existing {
        if key == client {
            if stored != request {
                return Err(coded(
                    "comparison_key_reused",
                    "This client request id already recorded a different selection; nothing was changed.",
                ));
            }
            let dto = read::group(&mut ctx, &group).await?;
            ctx.tx.commit().await?;
            return Ok((StatusCode::OK, Entity(dto)).into_response());
        }
        return Err(Problem::CodedConflict(
            "comparison_already_selected",
            format!(
                "Attempt {} was already selected for this comparison. Nothing was selected or published from your choice; reload to see the selection receipt.",
                label(ordinal)
            ),
            Some(json!({"selectedLabel": label(ordinal)})),
        ));
    }
    if g.status == "stopped" {
        return Err(stopped());
    }
    let eligible: bool =
        sqlx::query_scalar("SELECT comparison_selector(auth.current_tenant_id(), $1::text::uuid)")
            .bind(&g.task)
            .fetch_one(&mut *ctx.tx)
            .await?;
    if !eligible || !aicos_authz::can(&ctx.role, "run.start") {
        return Err(not_selector());
    }
    if i64::from(g.revision) != expected {
        return Err(stale(g.revision));
    }
    let row = sqlx::query(
        "SELECT a.ordinal, a.run_id::text FROM comparison_attempts a
          WHERE a.group_id=$1::text::uuid AND a.id=$2::text::uuid",
    )
    .bind(&group)
    .bind(&attempt)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::MissingDetail(
        "That attempt is not an attempt of this comparison.",
    ))?;
    let ordinal: i16 = row.try_get("ordinal")?;
    let run: String = row.try_get("run_id")?;
    let m = file_starts::manifest(&mut ctx.tx, &run).await?;
    if m["eligible"] != true {
        let why = m["refusal"]["message"]
            .as_str()
            .unwrap_or("Its output cannot be selected.");
        return Err(coded(
            "comparison_output_ineligible",
            format!(
                "Attempt {} cannot be selected: {why} Nothing was selected.",
                label(ordinal)
            ),
        ));
    }
    if m["manifestDigest"].as_str() != Some(output.as_str())
        || m["terminal"]["seq"].as_i64() != Some(i64::from(seq))
    {
        return Err(Problem::PreconditionFailed(
            "The attempt's output is not the one you reviewed. Open its evidence again before selecting it.",
            Some(g.revision),
        ));
    }
    let opened: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM comparison_evidence_opens WHERE attempt_id=$1::text::uuid
            AND opened_by=auth.current_user_id() AND output_digest=$2)",
    )
    .bind(&attempt)
    .bind(&output)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if !opened {
        return Err(coded(
            "comparison_evidence_unopened",
            format!(
                "Open attempt {}'s evidence before selecting it. Nothing was selected.",
                label(ordinal)
            ),
        ));
    }
    let selection: String = sqlx::query_scalar(
        "INSERT INTO comparison_selections (tenant_id, company_id, group_id, attempt_id, run_id,
            group_revision, terminal_seq, output_digest, rationale, client_request_id, request_digest, selected_by)
         SELECT g.tenant_id, g.company_id, g.id, $2::text::uuid, $3::text::uuid, $4, $5, $6, $7, $8, $9,
            auth.current_user_id()
           FROM comparison_groups g WHERE g.id=$1::text::uuid
         RETURNING id::text",
    )
    .bind(&group)
    .bind(&attempt)
    .bind(&run)
    .bind(g.revision)
    .bind(seq)
    .bind(&output)
    .bind(&rationale)
    .bind(&client)
    .bind(&request)
    .fetch_one(&mut *ctx.tx)
    .await?;
    sqlx::query(
        "UPDATE comparison_groups SET status='selected', revision=revision+1 WHERE id=$1::text::uuid",
    )
    .bind(&group)
    .execute(&mut *ctx.tx)
    .await?;
    let cancelled = cancel_live(&mut ctx, id, &group, Some(&run)).await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &group,
        kind: "comparison_group",
        version: g.revision + 1,
    }
    .record(
        &mut ctx.tx,
        "comparison_group.selected",
        "ComparisonResultSelected",
        json!({"selectionId": selection, "attempt": label(ordinal), "runId": run,
            "terminalSeq": seq, "outputDigest": output, "cancelledRuns": cancelled}),
        json!({"comparisonGroupId": group, "selectionId": selection, "runId": run}),
    )
    .await?;
    let dto = read::group(&mut ctx, &group).await?;
    ctx.tx.commit().await?;
    deliver_cancellations(app, &ctx.tenant, &ctx.user, id, &cancelled).await;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}

pub(super) async fn stop(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(group): Path<String>,
    req: Request,
) -> Response {
    stop_inner(&app, &id, group, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn stop_inner(
    app: &App,
    id: &RequestId,
    group: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "run.read").await?;
    let group = uuid_param("groupId", &group)?;
    let expected = write::expected(req.headers())?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let reason = match body.get("reason") {
        None | Some(Value::Null) => None,
        v => input::text(v, "reason", 1, 1000, &mut errors).map(|s| s.trim().to_owned()),
    };
    input::check_keys(body, &["reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let g = lock(&mut ctx, &group, not_stopper).await?;
    if g.status == "stopped" {
        return Err(stopped());
    }
    let allowed: bool =
        sqlx::query_scalar("SELECT comparison_stopper(auth.current_tenant_id(), $1::text::uuid)")
            .bind(&group)
            .fetch_one(&mut *ctx.tx)
            .await?;
    if !allowed || !aicos_authz::can(&ctx.role, "run.start") {
        return Err(not_stopper());
    }
    if i64::from(g.revision) != expected {
        return Err(stale(g.revision));
    }
    sqlx::query(
        "UPDATE comparison_groups SET status='stopped', revision=revision+1,
            stopped_by=auth.current_user_id(), stopped_at=clock_timestamp(), stop_reason=$2
          WHERE id=$1::text::uuid",
    )
    .bind(&group)
    .bind(&reason)
    .execute(&mut *ctx.tx)
    .await?;
    let cancelled = cancel_live(&mut ctx, id, &group, None).await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &group,
        kind: "comparison_group",
        version: g.revision + 1,
    }
    .record(
        &mut ctx.tx,
        "comparison_group.stopped",
        "ComparisonGroupStopped",
        json!({"reason": reason, "previousStatus": g.status, "cancelledRuns": cancelled}),
        json!({"comparisonGroupId": group}),
    )
    .await?;
    let dto = read::group(&mut ctx, &group).await?;
    ctx.tx.commit().await?;
    deliver_cancellations(app, &ctx.tenant, &ctx.user, id, &cancelled).await;
    Ok(Entity(dto).into_response())
}
