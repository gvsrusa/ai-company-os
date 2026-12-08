//! ADR-0230 addendum (Cowork 17c): a team over one applied plan, with stable seats, reasoning
//! generations and per-seat recovery controls.
//!
//! A team names its plan's workspace and one leader and any number of member seats. Each seat maps
//! to exactly one assignment of the plan and names the AI employee holding it; several seats may
//! name the same employee, so the seat id — never the employee — selects a member everywhere.
//! Roster edits (add, re-assign, promote, remove) compare-and-set the team's roster revision.
//! Controls act on one seat: `pause` holds back new work for its assignment (work in flight
//! finishes, reservations stay), `resume` lifts it, `reset` starts the next reasoning generation
//! (earlier runs of the seat are fenced by `team_seat_fence()`, while the transcript, mail,
//! receipts and run evidence stay), and `wake` / `retry` start the next run of the assignment by
//! the seat's employee through the ordinary start path, which re-checks admission. Mailbox counts,
//! approval badges, delegations and aggregate decisions are projected from the existing records
//! under their own authorization.
mod controls;
mod read;
mod roster;
use super::{Tx, scope, uuid_param};
use crate::http::Problem;
use axum::{
    Router,
    http::StatusCode,
    routing::{get, patch, post},
};

pub fn router() -> Router<crate::App> {
    Router::new()
        .route(
            "/v1/objectives/{objective_id}/teams",
            get(read::list).post(roster::create),
        )
        .route("/v1/teams/{team_id}", get(read::one).patch(roster::update))
        .route("/v1/teams/{team_id}/seats", post(roster::add_seat))
        .route(
            "/v1/teams/{team_id}/seats/{seat_id}",
            patch(roster::update_seat),
        )
        .route(
            "/v1/teams/{team_id}/seats/{seat_id}/controls",
            post(controls::control),
        )
}

/// A queued or running run whose last observed event is older than this has lost its heartbeat
/// (the same window as delegations, ADR-0230 17b).
const HEARTBEAT_STALE_SECONDS: i64 = 600;
/// Most seats one team holds.
const SEATS_MAX: usize = 50;

fn coded(code: &'static str, detail: impl Into<String>) -> Problem {
    Problem::CodedConflict(code, detail.into(), None)
}

fn forbidden(code: &'static str, detail: &str) -> Problem {
    Problem::Refused(StatusCode::FORBIDDEN, code, detail.to_owned())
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

/// How a seat's current run reads, separating a lost heartbeat from an observed failure.
fn execution(run_state: Option<&str>, stale: bool) -> &'static str {
    match run_state {
        None => "idle",
        Some("queued" | "running") if stale => "dormant",
        Some("queued" | "running") => "working",
        Some("succeeded") => "succeeded",
        Some("cancelled") => "stopped",
        Some(_) => "failed",
    }
}

/// What a person may do to one seat now. `acts` is whether they act for it (owner, admin, a
/// steward of the leader, or a steward of the seat's own assignment) with a writing role;
/// `starts` whether they may also start runs.
fn allowed_controls(
    team_active: bool,
    state: &str,
    execution: &str,
    acts: bool,
    starts: bool,
) -> Vec<&'static str> {
    if !team_active || !acts {
        return vec![];
    }
    match state {
        "paused" => vec!["resume", "reset"],
        "active" => {
            let mut c = vec![];
            if starts && execution == "idle" {
                c.push("wake");
            }
            if starts && matches!(execution, "failed" | "stopped") {
                c.push("retry");
            }
            c.extend(["pause", "reset"]);
            c
        }
        _ => vec![],
    }
}

/// The caller's standing, for viewer flags.
struct Viewer<'a> {
    role: &'a str,
}

impl Viewer<'_> {
    fn writer(&self) -> bool {
        aicos_authz::can(self.role, "task.write")
    }
    fn starter(&self) -> bool {
        aicos_authz::can(self.role, "run.start")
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

/// Serializes changes to one seated assignment against a concurrent delegation admission
/// (`team_assignment_seat_hold`, migration 0240 takes the same lock).
async fn hold_task(tx: &mut Tx, task: &str) -> Result<(), Problem> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('team_seat_task:' || $1, 0))")
        .bind(task)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Cowork 17c hook for the 17b admission: a paused seat holds back admission of a delegation from
/// or to its assignment. Takes the seat locks in the trigger's order, then reports the hold as a
/// stable problem instead of the trigger's backstop exception.
pub(in crate::resources) async fn admission_hold(
    tx: &mut Tx,
    draft: &str,
    leader: (&str, &str),
    child: (&str, &str),
) -> Result<(), Problem> {
    hold_task(tx, leader.1).await?;
    hold_task(tx, child.1).await?;
    let paused: Option<String> = sqlx::query_scalar(
        "SELECT s.assignment_key FROM team_seats s JOIN teams t ON t.tenant_id=s.tenant_id AND t.id=s.team_id
          WHERE t.status='active' AND t.draft_id=$1::text::uuid AND s.state='paused'
            AND s.assignment_key IN ($2, $3) LIMIT 1",
    )
    .bind(draft)
    .bind(leader.0)
    .bind(child.0)
    .fetch_optional(&mut **tx)
    .await?;
    match paused {
        Some(key) => Err(coded(
            "team_seat_paused",
            format!(
                "The team seat for {key} is paused, so no delegation from or to it is admitted. Resume the seat first. Nothing was reserved."
            ),
        )),
        None => Ok(()),
    }
}

/// Cowork 17c hook for 17b results and the aggregate review: refuses a result whose run belongs to
/// a superseded reasoning generation of its seat, or to a removed seat.
pub(in crate::resources) async fn refuse_superseded_run(
    tx: &mut Tx,
    run: &str,
    what: &str,
) -> Result<(), Problem> {
    let status: Option<String> = sqlx::query_scalar(
        "SELECT team_seat_run_status(auth.current_tenant_id(), $1::text::uuid)",
    )
    .bind(run)
    .fetch_one(&mut **tx)
    .await?;
    match status.as_deref() {
        None => Ok(()),
        Some(s) => Err(coded(
            "team_seat_result_superseded",
            format!(
                "{what} comes from a run of a {} team seat; only work of the seat's current reasoning generation counts. Nothing was recorded.",
                if s == "removed" {
                    "removed"
                } else {
                    "superseded generation of its"
                }
            ),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn execution_separates_lost_heartbeat_from_failure() {
        assert_eq!(execution(None, false), "idle");
        assert_eq!(execution(Some("running"), false), "working");
        assert_eq!(execution(Some("queued"), true), "dormant");
        assert_eq!(execution(Some("running"), true), "dormant");
        assert_eq!(execution(Some("failed"), true), "failed");
        assert_eq!(execution(Some("cancelled"), false), "stopped");
        assert_eq!(execution(Some("succeeded"), true), "succeeded");
    }

    #[test]
    fn controls_follow_state_and_authority() {
        assert_eq!(
            allowed_controls(true, "active", "idle", true, true),
            vec!["wake", "pause", "reset"]
        );
        assert_eq!(
            allowed_controls(true, "active", "failed", true, true),
            vec!["retry", "pause", "reset"]
        );
        assert_eq!(
            allowed_controls(true, "active", "dormant", true, true),
            vec!["pause", "reset"]
        );
        assert_eq!(
            allowed_controls(true, "active", "working", true, true),
            vec!["pause", "reset"]
        );
        assert_eq!(
            allowed_controls(true, "active", "idle", true, false),
            vec!["pause", "reset"]
        );
        assert_eq!(
            allowed_controls(true, "paused", "idle", true, true),
            vec!["resume", "reset"]
        );
        assert!(allowed_controls(true, "removed", "idle", true, true).is_empty());
        assert!(allowed_controls(false, "active", "idle", true, true).is_empty());
        assert!(allowed_controls(true, "active", "idle", false, true).is_empty());
    }

    #[test]
    fn identifiers_are_strict() {
        assert!(client_id("seat-0001") && !client_id("short") && !client_id("bad id 0001"));
        assert!(plan_key("api") && !plan_key("Api") && !plan_key("-x"));
        assert!(sha256("x").starts_with("sha256:") && sha256("x").len() == 71);
    }
}
