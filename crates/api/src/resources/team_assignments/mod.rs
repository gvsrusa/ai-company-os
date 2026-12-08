//! ADR-0230 addendum (Cowork 17b): bounded child work a leader assignment delegates to another
//! assignment of the same applied plan, inside the leader's active mandate (the parent authority
//! and spend envelope).
//!
//! A steward of the leader (or the leader's live run, authenticated by its run envelope) proposes
//! a delegation with a permitted scope, a cap and an expiry. The parent sponsor, or an owner or
//! admin, approves or rejects it, and separately admits it: admission locks the parent mandate,
//! re-derives the remaining envelope (the parent's own spend plus every child's reservation or
//! actual charge, counted once) and reserves the child's cap. A steward of the child then binds
//! exactly one run of the child assignment; `team_assignment_fence()` refuses that run's next
//! effect once the delegation ends, expires, or its parent mandate stops. The child stages
//! shared-file successors against exact base digests; two results for one path and base stay
//! separate until the sponsor chooses one. An independent reviewer opens each pinned result and
//! records the aggregate decision against the leader's criteria.
mod decide;
mod propose;
mod read;
mod results;
use super::{Tx, scope, service_scope, uuid_param};
use crate::{
    App,
    http::{Problem, parsed_uuid},
};
use axum::{
    Router,
    http::{HeaderMap, StatusCode, header},
    routing::{get, post},
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/objectives/{objective_id}/team-assignments",
            get(read::board).post(propose::propose),
        )
        .route(
            "/v1/agent-runs/{run_id}/team-assignments",
            post(propose::propose_as_run),
        )
        .route("/v1/team-assignments/{assignment_id}", get(read::one))
        .route(
            "/v1/team-assignments/{assignment_id}/review",
            post(decide::review),
        )
        .route(
            "/v1/team-assignments/{assignment_id}/admission",
            post(decide::admit),
        )
        .route(
            "/v1/team-assignments/{assignment_id}/removal",
            post(decide::remove),
        )
        .route(
            "/v1/team-assignments/{assignment_id}/child-run",
            post(decide::bind),
        )
        .route(
            "/v1/team-assignments/{assignment_id}/results",
            post(results::stage),
        )
        .route(
            "/v1/team-assignment-results/{result_id}/content",
            get(results::content),
        )
        .route(
            "/v1/objectives/{objective_id}/team-assignments/reconciliation",
            post(decide::reconcile),
        )
        .route(
            "/v1/objectives/{objective_id}/team-assignments/resolutions",
            post(results::resolve),
        )
        .route(
            "/v1/objectives/{objective_id}/team-assignments/reviews",
            post(results::aggregate),
        )
}

/// A running or queued child run whose last observed event is older than this has lost its
/// heartbeat: it is reported as `timeout`, distinct from an observed failure or a removal.
const HEARTBEAT_STALE_SECONDS: i64 = 600;

/// ISO-8601 UTC text of a timestamp column, as a static SQL fragment.
macro_rules! iso {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}
pub(crate) use iso;

fn coded(code: &'static str, detail: impl Into<String>) -> Problem {
    Problem::CodedConflict(code, detail.into(), None)
}

fn forbidden(code: &'static str, detail: &str) -> Problem {
    Problem::Refused(StatusCode::FORBIDDEN, code, detail.to_owned())
}

fn authority_required() -> Problem {
    forbidden(
        "team_assignment_authority_required",
        "Only the sponsor of the parent mandate, or an owner or admin, decides this delegation. Nothing was changed.",
    )
}

fn sha256(text: &str) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, text.as_bytes()))
    )
}

fn plan_key(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=40).contains(&b.len())
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

fn client_id(s: &str) -> bool {
    (8..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

fn digest_text(s: &str) -> bool {
    s.len() == 71
        && s.starts_with("sha256:")
        && s[7..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// A shared-file path relative to the project root: no leading slash, no backslash, no empty,
/// `.` or `..` segment, no control characters.
fn shared_path(s: &str) -> bool {
    (1..=1000).contains(&s.chars().count())
        && !s.starts_with('/')
        && !s.contains('\\')
        && !s.chars().any(char::is_control)
        && s.split('/')
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

/// Whether a result path lies inside the delegation's permitted paths (any when none are named).
fn within(path: &str, scope: &[String]) -> bool {
    scope.is_empty()
        || scope.iter().any(|p| {
            path == p
                || path
                    .strip_prefix(p.as_str())
                    .is_some_and(|r| r.starts_with('/'))
        })
}

/// How a delegation stands for its readers. A stopped parent or a passed expiry wins over an
/// open state; an admitted child is read from its run: succeeded, observed failure, a lost
/// heartbeat (`timeout`) or still running.
fn outcome(
    status: &str,
    end_reason: Option<&str>,
    expired: bool,
    parent_active: bool,
    run_state: Option<&str>,
    stale: bool,
) -> &'static str {
    let run = || match run_state {
        Some("succeeded") => "succeeded",
        Some("queued" | "running") if stale => "timeout",
        Some("queued" | "running") => "running",
        Some(_) => "failed",
        None => "awaiting_run",
    };
    match status {
        "rejected" => "rejected",
        "ended" => match end_reason {
            Some("removed") => "removed",
            Some("parent_stopped") => "parent_stopped",
            Some("expired") => "expired",
            _ => match run() {
                "succeeded" => "succeeded",
                _ => "failed",
            },
        },
        _ if !parent_active => "parent_stopped",
        _ if expired => "expired",
        "proposed" => "awaiting_review",
        "approved" => "awaiting_admission",
        _ => run(),
    }
}

/// What one delegation charges its parent envelope, counted once: an open admission holds the
/// larger of its reservation and what its run consumed or holds; an ended, admitted delegation
/// charges what was settled (or, until settled, what its run consumed or holds); one that was
/// never admitted charges nothing.
fn charged(status: &str, reserved: Option<i64>, used: i64, settled: Option<(i64, i64)>) -> i64 {
    match (status, reserved) {
        (_, None) => 0,
        ("admitted", Some(r)) => r.max(used),
        (_, Some(_)) => settled.map_or(used, |(s, a)| s + a),
    }
}

/// One delegation as it is read, with what it charges its parent.
struct Delegation {
    dto: Value,
    charged: i64,
}

const ROWS: &str = concat!(
    r#"SELECT a.id::text, a.generation, a.draft_id::text, a.objective_id::text,
       a.leader_key, a.leader_task_id::text, lt.title AS leader_title,
       a.child_key, a.child_task_id::text, ct.title AS child_title, ct.state AS child_state,
       emp.agent_id::text AS child_agent_id, g.name AS child_agent_name,
       a.parent_mandate_id::text, a.sponsor_id::text, a.parent_run_id::text, a.proposed_by::text,
       a.client_request_id, a.scope_summary, a.scope_paths, a.cap_micros, "#,
    iso!("a.expires_at"),
    r#" AS expires_at, a.expires_at <= now() AS expired, a.status,
       a.reviewed_by::text, "#,
    iso!("a.reviewed_at"),
    r#" AS reviewed_at, a.review_note, a.admitted_by::text, "#,
    iso!("a.admitted_at"),
    r#" AS admitted_at, a.reserved_micros, a.child_run_id::text, r.state AS run_state, "#,
    iso!("a.bound_at"),
    r#" AS bound_at, "#,
    iso!("hb.at"),
    r#" AS heartbeat_at,
       coalesce(r.state IN ('queued','running')
         AND coalesce(hb.at, r.created_at) < now() - make_interval(secs => $5), false) AS stale,
       a.ended_by::text, "#,
    iso!("a.ended_at"),
    r#" AS ended_at, a.end_reason, a.end_note, a.settled_micros, a.ambiguous_micros, "#,
    iso!("a.settled_at"),
    r#" AS settled_at, (m.status = 'active' AND m.expires_at > now()) AS parent_active,
       coalesce(sp.consumed, 0)::bigint AS consumed, coalesce(sp.outstanding, 0)::bigint AS outstanding,
       coalesce(sp.ambiguous, 0)::bigint AS ambiguous,
       team_mail_steward(a.tenant_id, a.child_task_id) AS child_steward, "#,
    iso!("a.created_at"),
    r#" AS created_at
  FROM team_assignments a
  JOIN run_mandates m ON m.tenant_id = a.tenant_id AND m.id = a.parent_mandate_id
  LEFT JOIN tasks lt ON lt.tenant_id = a.tenant_id AND lt.id = a.leader_task_id
  LEFT JOIN tasks ct ON ct.tenant_id = a.tenant_id AND ct.id = a.child_task_id
  LEFT JOIN plan_draft_launches l
    ON l.tenant_id = a.tenant_id AND l.draft_id = a.draft_id AND l.task_id = a.child_task_id
  LEFT JOIN LATERAL (
    SELECT x.agent_id FROM agent_runs x
     WHERE x.tenant_id = a.tenant_id AND x.task_id = a.child_task_id AND x.review_of_run_id IS NULL
     ORDER BY x.created_at DESC, x.id DESC LIMIT 1) lr ON true
  LEFT JOIN LATERAL (SELECT coalesce(l.agent_id, lr.agent_id, ct.assignee_agent_id) AS agent_id) emp ON true
  LEFT JOIN agents g ON g.tenant_id = a.tenant_id AND g.id = emp.agent_id
  LEFT JOIN agent_runs r ON r.tenant_id = a.tenant_id AND r.id = a.child_run_id
  LEFT JOIN LATERAL (SELECT max(e.created_at) AS at FROM run_events e
                      WHERE e.tenant_id = a.tenant_id AND e.run_id = a.child_run_id) hb ON true
  LEFT JOIN LATERAL (
    SELECT sum(CASE WHEN x.state = 'settled' THEN x.settled_micros ELSE 0 END) AS consumed,
           sum(CASE WHEN x.state = 'held' THEN x.reserved_micros ELSE 0 END) AS outstanding,
           sum(CASE WHEN x.state = 'ambiguous' THEN x.reserved_micros ELSE 0 END) AS ambiguous
      FROM model_spend_reservations x
     WHERE x.tenant_id = a.tenant_id AND x.agent_run_id = a.child_run_id) sp ON true
 WHERE ($1::text IS NULL OR a.id = $1::text::uuid)
   AND ($2::text IS NULL OR a.draft_id = $2::text::uuid)
   AND ($3::text IS NULL OR a.leader_key = $3)
   AND ($4::text IS NULL OR a.parent_mandate_id = $4::text::uuid)
 ORDER BY a.created_at, a.id"#
);

/// Which delegations to read: one by id, a leader's (draft and key), or a parent mandate's.
#[derive(Default)]
struct Filter<'a> {
    id: Option<&'a str>,
    draft: Option<&'a str>,
    leader: Option<&'a str>,
    mandate: Option<&'a str>,
}

/// The caller's standing, for viewer flags.
struct Viewer<'a> {
    user: &'a str,
    role: &'a str,
}

impl Viewer<'_> {
    fn writer(&self) -> bool {
        aicos_authz::can(self.role, "task.write")
    }
    fn decides(&self, sponsor: &str) -> bool {
        self.writer() && (self.user == sponsor || matches!(self.role, "owner" | "admin"))
    }
}

async fn delegations(
    tx: &mut Tx,
    f: Filter<'_>,
    v: &Viewer<'_>,
) -> Result<Vec<Delegation>, Problem> {
    let rows = sqlx::query(ROWS)
        .bind(f.id)
        .bind(f.draft)
        .bind(f.leader)
        .bind(f.mandate)
        .bind(HEARTBEAT_STALE_SECONDS as f64)
        .fetch_all(&mut **tx)
        .await?;
    rows.iter()
        .map(|r| {
            let status: String = r.try_get("status")?;
            let end_reason: Option<String> = r.try_get("end_reason")?;
            let parent_active: bool = r.try_get("parent_active")?;
            let expired: bool = r.try_get("expired")?;
            let run_state: Option<String> = r.try_get("run_state")?;
            let run: Option<String> = r.try_get("child_run_id")?;
            let sponsor: String = r.try_get("sponsor_id")?;
            let reserved: Option<i64> = r.try_get("reserved_micros")?;
            let (consumed, outstanding, ambiguous): (i64, i64, i64) = (
                r.try_get("consumed")?,
                r.try_get("outstanding")?,
                r.try_get("ambiguous")?,
            );
            let settled_at: Option<String> = r.try_get("settled_at")?;
            let settled = settled_at
                .as_ref()
                .map(|_| -> Result<(i64, i64), Problem> {
                    Ok((
                        r.try_get::<Option<i64>, _>("settled_micros")?.unwrap_or(0),
                        r.try_get::<Option<i64>, _>("ambiguous_micros")?.unwrap_or(0),
                    ))
                })
                .transpose()?;
            let outcome = outcome(
                &status,
                end_reason.as_deref(),
                expired,
                parent_active,
                run_state.as_deref(),
                r.try_get("stale")?,
            );
            let open = matches!(status.as_str(), "proposed" | "approved" | "admitted");
            let live = open && parent_active && !expired;
            let decides = v.decides(&sponsor);
            let child_steward: bool = r.try_get("child_steward")?;
            let at = |k: &str| r.try_get::<Option<String>, _>(k);
            let by_at = |by: &str, when: &str| -> Result<Value, Problem> {
                Ok(match (at(by)?, at(when)?) {
                    (Some(b), Some(w)) => json!({"by":b,"at":w}),
                    _ => Value::Null,
                })
            };
            let mut review = by_at("reviewed_by", "reviewed_at")?;
            if let Some(o) = review.as_object_mut() {
                o.insert("note".into(), json!(at("review_note")?));
            }
            let mut admission = by_at("admitted_by", "admitted_at")?;
            if let Some(o) = admission.as_object_mut() {
                o.insert("reservedMicros".into(), json!(reserved));
            }
            let mut end = by_at("ended_by", "ended_at")?;
            if let Some(o) = end.as_object_mut() {
                o.insert("reason".into(), json!(end_reason));
                o.insert("note".into(), json!(at("end_note")?));
            }
            let charge = charged(&status, reserved, consumed + outstanding + ambiguous, settled);
            Ok(Delegation {
                charged: charge,
                dto: json!({
                    "id": r.try_get::<&str,_>("id")?,
                    "generation": r.try_get::<i32,_>("generation")?,
                    "objectiveId": r.try_get::<&str,_>("objective_id")?,
                    "draftId": r.try_get::<&str,_>("draft_id")?,
                    "leader": {"key": r.try_get::<&str,_>("leader_key")?, "taskId": r.try_get::<&str,_>("leader_task_id")?,
                        "title": r.try_get::<Option<&str>,_>("leader_title")?},
                    "child": {"key": r.try_get::<&str,_>("child_key")?, "taskId": r.try_get::<&str,_>("child_task_id")?,
                        "title": r.try_get::<Option<&str>,_>("child_title")?,
                        "employee": match (at("child_agent_id")?, at("child_agent_name")?) {
                            (Some(i), Some(n)) => json!({"id":i,"name":n}),
                            _ => Value::Null,
                        }},
                    "parent": {"mandateId": r.try_get::<&str,_>("parent_mandate_id")?, "sponsorId": sponsor,
                        "runId": at("parent_run_id")?, "active": parent_active},
                    "proposedBy": {"kind": if at("parent_run_id")?.is_some() { "agent" } else { "person" },
                        "userId": r.try_get::<&str,_>("proposed_by")?, "runId": at("parent_run_id")?},
                    "clientRequestId": r.try_get::<&str,_>("client_request_id")?,
                    "scope": {"summary": r.try_get::<&str,_>("scope_summary")?,
                        "paths": r.try_get::<Vec<String>,_>("scope_paths")?},
                    "capMicros": r.try_get::<i64,_>("cap_micros")?,
                    "expiresAt": r.try_get::<&str,_>("expires_at")?,
                    "status": status,
                    "outcome": outcome,
                    "review": review,
                    "admission": admission,
                    "run": run.as_ref().map(|id| -> Result<Value, Problem> {
                        Ok(json!({"id": id, "state": run_state, "boundAt": at("bound_at")?,
                            "lastHeartbeatAt": at("heartbeat_at")?}))
                    }).transpose()?,
                    "end": end,
                    "spend": {"consumedMicros": consumed, "outstandingMicros": outstanding,
                        "ambiguousMicros": ambiguous, "chargedMicros": charge},
                    "settlement": match settled { Some((s, a)) => json!({"settledMicros": s, "ambiguousMicros": a, "at": settled_at}), None => Value::Null },
                    "createdAt": r.try_get::<&str,_>("created_at")?,
                    "viewer": {
                        "canReview": decides && live && status == "proposed",
                        "canAdmit": decides && live && status == "approved",
                        "canRemove": decides && open,
                        "canBind": (decides || (v.writer() && child_steward)) && live && status == "admitted" && run.is_none(),
                        "canStage": v.writer() && child_steward && live && status == "admitted" && run.is_some(),
                    },
                }),
            })
        })
        .collect()
}

async fn one(tx: &mut Tx, id: &str, v: &Viewer<'_>) -> Result<Delegation, Problem> {
    delegations(
        tx,
        Filter {
            id: Some(id),
            ..Filter::default()
        },
        v,
    )
    .await?
    .pop()
    .ok_or(Problem::Missing)
}

/// What the parent mandate's own (non-review) runs spent or hold, excluding every bound child.
async fn parent_spent(tx: &mut Tx, mandate: &str) -> Result<i64, Problem> {
    Ok(sqlx::query_scalar(
        "SELECT coalesce(sum(CASE WHEN x.state='settled' THEN x.settled_micros
                                  WHEN x.state IN ('held','ambiguous') THEN x.reserved_micros ELSE 0 END), 0)::bigint
           FROM model_spend_reservations x
           JOIN agent_runs r ON r.tenant_id=x.tenant_id AND r.id=x.agent_run_id
          WHERE r.mandate_id=$1::text::uuid AND r.review_of_run_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM team_assignments a
                             WHERE a.tenant_id=r.tenant_id AND a.child_run_id=r.id)",
    )
    .bind(mandate)
    .fetch_one(&mut **tx)
    .await?)
}

/// The parent mandate's envelope as delegations see it.
struct Bound {
    budget: i64,
    review_share: i64,
    parent_spent: i64,
    children: i64,
}

impl Bound {
    fn envelope(&self) -> i64 {
        self.budget - self.review_share
    }
    fn remaining(&self) -> i64 {
        self.envelope() - self.parent_spent - self.children
    }
}

async fn bound(
    tx: &mut Tx,
    mandate: &str,
    except: Option<&str>,
    v: &Viewer<'_>,
) -> Result<Bound, Problem> {
    let (budget, review_share): (i64, i64) = sqlx::query_as(
        "SELECT budget_micros, review_share_micros FROM run_mandates WHERE id=$1::text::uuid",
    )
    .bind(mandate)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    let children = delegations(
        tx,
        Filter {
            mandate: Some(mandate),
            ..Filter::default()
        },
        v,
    )
    .await?
    .iter()
    .filter(|d| except.is_none_or(|e| d.dto["id"] != e))
    .map(|d| d.charged)
    .sum();
    Ok(Bound {
        budget,
        review_share,
        parent_spent: parent_spent(tx, mandate).await?,
        children,
    })
}

/// The tenant and run named by a valid run envelope in `Authorization: Bearer`.
pub(in crate::resources) fn run_envelope(
    app: &App,
    headers: &HeaderMap,
    run: &str,
) -> Result<(String, String), Problem> {
    let key = app.work_key.as_deref().ok_or_else(|| {
        Problem::NotReadyDetail(
            "The worker envelope signing key is not configured on this deployment.".into(),
        )
    })?;
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or(Problem::UnauthorizedDetail(
            "A valid run envelope is required.",
        ))?;
    let now = chrono::Utc::now().timestamp_millis() as f64;
    let scope = aicos_api_core::envelope::verify(token, key.as_bytes(), now)
        .map_err(|_| Problem::UnauthorizedDetail("A valid run envelope is required."))?;
    let run = parsed_uuid(run).map(|u| u.to_string());
    if run.as_deref() != Some(scope.run_id.as_str()) {
        return Err(Problem::UnauthorizedDetail(
            "The run envelope is for another run.",
        ));
    }
    Ok((scope.tenant_id, scope.run_id))
}

/// An agent sender resolved from its authenticated run: the run's assignment in an applied plan,
/// its employee, and the sponsor and active mandate the run works under. Never caller-supplied.
pub(in crate::resources) struct RunSender {
    pub run: String,
    pub task: String,
    pub agent: Option<String>,
    pub mandate: String,
    pub sponsor: String,
    pub draft: String,
    pub key: String,
    pub objective: String,
}

/// Authenticates the run envelope, passes the run's effect fence and resolves the agent sender
/// in a service-scoped transaction. `code` names the refusal when the run cannot act for an
/// assignment (it is not the assignment's current run, or works under no active mandate).
pub(in crate::resources) async fn run_sender(
    app: &App,
    headers: &HeaderMap,
    run: &str,
    code: &'static str,
) -> Result<(super::TenantScope, RunSender), Problem> {
    let (tenant, run) = run_envelope(app, headers, run)?;
    let mut ctx = service_scope(app.db.begin().await?, tenant).await?;
    sqlx::query("SAVEPOINT team_run_fence")
        .execute(&mut *ctx.tx)
        .await?;
    let fenced = sqlx::query("SELECT run_effect_fence($1::text::uuid, $2::text::uuid)")
        .bind(&ctx.tenant)
        .bind(&run)
        .execute(&mut *ctx.tx)
        .await;
    if let Err(e) = fenced {
        let message = e
            .as_database_error()
            .map(|d| d.message().to_owned())
            .ok_or(Problem::Internal)?;
        return Err(Problem::Refused(
            StatusCode::CONFLICT,
            fence_code(&message),
            message.chars().take(500).collect(),
        ));
    }
    sqlx::query("RELEASE SAVEPOINT team_run_fence")
        .execute(&mut *ctx.tx)
        .await?;
    let r = sqlx::query(
        "SELECT r.task_id::text AS task_id, r.agent_id::text AS agent_id, r.review_of_run_id IS NULL AS implementing,
                m.id::text AS mandate_id, m.sponsor_id::text AS sponsor_id,
                (m.status='active' AND m.expires_at > now()) AS mandate_active,
                k.key, k.draft_id::text AS draft_id, d.objective_id::text AS objective_id,
                r.id = (SELECT x.id FROM agent_runs x WHERE x.tenant_id=r.tenant_id AND x.task_id=r.task_id
                          AND x.review_of_run_id IS NULL ORDER BY x.created_at DESC, x.id DESC LIMIT 1) AS current
           FROM agent_runs r
           LEFT JOIN run_mandates m ON m.tenant_id=r.tenant_id AND m.id=r.mandate_id
           LEFT JOIN plan_draft_tasks k ON k.tenant_id=r.tenant_id AND k.created_task_id=r.task_id
           LEFT JOIN plan_drafts d ON d.tenant_id=k.tenant_id AND d.id=k.draft_id AND d.status='applied'
          WHERE r.id=$1::text::uuid
          ORDER BY d.applied_at DESC NULLS LAST LIMIT 1",
    )
    .bind(&run)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let refuse = |why: &str| Err(forbidden(code, &format!("{why} Nothing was recorded.")));
    let (Some(key), Some(draft), Some(objective)) = (
        r.try_get::<Option<String>, _>("key")?,
        r.try_get::<Option<String>, _>("draft_id")?,
        r.try_get::<Option<String>, _>("objective_id")?,
    ) else {
        return refuse("This run's task is not an assignment of an applied plan.");
    };
    if !r.try_get::<bool, _>("implementing")? || !r.try_get::<bool, _>("current")? {
        return refuse("This run is not its assignment's current implementing run.");
    }
    let (Some(mandate), Some(sponsor)) = (
        r.try_get::<Option<String>, _>("mandate_id")?,
        r.try_get::<Option<String>, _>("sponsor_id")?,
    ) else {
        return refuse("This run works under no mandate, so no sponsor answers for what it sends.");
    };
    if !r.try_get::<bool, _>("mandate_active")? {
        return refuse("The mandate this run works under is no longer active.");
    }
    Ok((
        ctx,
        RunSender {
            run,
            task: r.try_get("task_id")?,
            agent: r.try_get("agent_id")?,
            mandate,
            sponsor,
            draft,
            key,
            objective,
        },
    ))
}

/// A database refusal from `run_effect_fence()` as a stable code.
fn fence_code(message: &str) -> &'static str {
    let reason = message
        .strip_prefix("run_effect_refused: ")
        .and_then(|m| m.split(':').next())
        .unwrap_or("");
    match reason {
        "company_paused" => "company_paused",
        "fleet_stopped" => "fleet_stopped",
        "mandate_inactive" => "mandate_inactive",
        "knowledge_quarantined" => "knowledge_quarantined",
        "team_assignment_inactive" => "team_assignment_inactive",
        "team_seat_superseded" => "team_seat_superseded",
        "team_seat_removed" => "team_seat_removed",
        _ => "run_effect_refused",
    }
}

/// The objective's applied plan (the named one, or the latest): id, company, project.
async fn applied_plan(
    tx: &mut Tx,
    objective: &str,
    draft: Option<&str>,
) -> Result<Option<(String, String, String)>, Problem> {
    sqlx::query("SELECT 1 FROM objectives WHERE id=$1::text::uuid")
        .bind(objective)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    Ok(sqlx::query_as(
        "SELECT d.id::text, d.company_id::text, d.project_id::text FROM plan_drafts d
          WHERE d.objective_id=$1::text::uuid AND d.status='applied'
            AND ($2::text IS NULL OR d.id=$2::text::uuid)
          ORDER BY d.applied_at DESC, d.id DESC LIMIT 1",
    )
    .bind(objective)
    .bind(draft)
    .fetch_optional(&mut **tx)
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outcomes_distinguish_timeout_failure_removal_and_stop() {
        assert_eq!(
            outcome("proposed", None, false, true, None, false),
            "awaiting_review"
        );
        assert_eq!(
            outcome("approved", None, false, true, None, false),
            "awaiting_admission"
        );
        assert_eq!(
            outcome("admitted", None, false, true, None, false),
            "awaiting_run"
        );
        assert_eq!(
            outcome("admitted", None, false, true, Some("running"), false),
            "running"
        );
        assert_eq!(
            outcome("admitted", None, false, true, Some("running"), true),
            "timeout"
        );
        assert_eq!(
            outcome("admitted", None, false, true, Some("failed"), true),
            "failed"
        );
        assert_eq!(
            outcome("admitted", None, false, true, Some("succeeded"), false),
            "succeeded"
        );
        assert_eq!(
            outcome("admitted", None, false, false, Some("running"), false),
            "parent_stopped"
        );
        assert_eq!(
            outcome("approved", None, true, true, None, false),
            "expired"
        );
        assert_eq!(
            outcome("ended", Some("removed"), true, false, Some("running"), true),
            "removed"
        );
        assert_eq!(
            outcome(
                "ended",
                Some("run_finished"),
                false,
                true,
                Some("cancelled"),
                false
            ),
            "failed"
        );
        assert_eq!(
            outcome("rejected", None, true, false, None, false),
            "rejected"
        );
    }

    #[test]
    fn a_child_charges_its_parent_once() {
        assert_eq!(charged("proposed", None, 0, None), 0);
        assert_eq!(charged("ended", None, 0, None), 0);
        assert_eq!(charged("admitted", Some(500), 120, None), 500);
        assert_eq!(charged("admitted", Some(500), 620, None), 620);
        assert_eq!(charged("ended", Some(500), 120, None), 120);
        assert_eq!(charged("ended", Some(500), 120, Some((100, 30))), 130);
        let b = Bound {
            budget: 1_000,
            review_share: 100,
            parent_spent: 50,
            children: 600,
        };
        assert_eq!(b.envelope(), 900);
        assert_eq!(b.remaining(), 250);
    }

    #[test]
    fn shared_paths_are_relative_and_scoped() {
        assert!(shared_path("db/orders.sql"));
        for bad in [
            "",
            "/etc/passwd",
            "a/../b",
            "./a",
            "a//b",
            "a\\b",
            "a/\u{7}",
        ] {
            assert!(!shared_path(bad), "{bad:?}");
        }
        let scope = vec!["db".to_owned(), "api/routes.ts".to_owned()];
        assert!(within("db/orders.sql", &scope));
        assert!(within("api/routes.ts", &scope));
        assert!(!within("dbx/orders.sql", &scope));
        assert!(!within("api/routes.tsx", &scope));
        assert!(within("anything", &[]));
    }

    #[test]
    fn fence_refusals_keep_stable_codes() {
        assert_eq!(
            fence_code("run_effect_refused: team_assignment_inactive: the delegation ended"),
            "team_assignment_inactive"
        );
        assert_eq!(
            fence_code("run_effect_refused: mandate_inactive: revoked"),
            "mandate_inactive"
        );
        assert_eq!(fence_code("run_cancel_requested: x"), "run_effect_refused");
    }

    #[test]
    fn identifiers_are_strict() {
        assert!(client_id("req-0001") && !client_id("short") && !client_id("bad id 0001"));
        assert!(plan_key("api") && !plan_key("Api") && !plan_key("-x"));
        assert!(digest_text(&sha256("x")) && !digest_text("sha256:XYZ"));
    }
}
