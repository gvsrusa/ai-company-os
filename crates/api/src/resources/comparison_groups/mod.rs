//! ADR-0246 (Cowork 18): comparison groups — two isolated attempts against one pinned brief,
//! compared side by side, with one immutable selection and a publication fence.
//!
//! - Preview pins the parent task's brief (its version and digest) and shows each attempt's
//!   employee, effective reservation and the joint headroom. Create re-checks the pin (412 when
//!   the brief changed), takes the company spend lock admission takes, creates one comparison
//!   child task per attempt (a copy of the brief on the same repository), starts each attempt's
//!   one run through the ordinary start path with its cap as the run's cost ceiling, verifies the
//!   joint headroom covers both actual reservations, and only after commit hands both runs to
//!   dispatch. A refusal anywhere creates nothing.
//! - Evidence shows an attempt's final files (ADR-0161 manifest) and records the reader's first
//!   open at that digest. Selection binds the group revision, the attempt, its terminal event and
//!   its exact output digest; at most one exists. Stop ends the group and cancels its live runs.
//! - Publication is the parent task's ordinary start from the selected attempt's files; the
//!   database refuses every other cross-task source and every self-publication of an attempt.
mod create;
mod decide;
mod read;
use super::{Tx, scope, uuid_param};
use crate::http::Problem;
use axum::{
    Router,
    http::StatusCode,
    routing::{get, post},
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<crate::App> {
    Router::new()
        .route(
            "/v1/tasks/{task_id}/comparison-groups",
            get(read::list).post(create::create),
        )
        .route(
            "/v1/tasks/{task_id}/comparison-groups/preview",
            post(create::preview),
        )
        .route("/v1/comparison-groups/{group_id}", get(read::one))
        .route(
            "/v1/comparison-groups/{group_id}/attempts/{attempt_id}/evidence",
            get(read::evidence),
        )
        .route(
            "/v1/comparison-groups/{group_id}/selection",
            post(decide::select),
        )
        .route("/v1/comparison-groups/{group_id}/stop", post(decide::stop))
}

/// Largest reservation one attempt may carry ($1,000,000 in micro-dollars).
const CAP_MAX_MICROS: i64 = 1_000_000_000_000;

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

fn client_id(s: &str) -> bool {
    (8..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

fn digest(s: &str) -> bool {
    s.strip_prefix("sha256:").is_some_and(|h| {
        h.len() == 64
            && h.bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    })
}

fn label(ordinal: i16) -> &'static str {
    if ordinal == 1 { "A" } else { "B" }
}

/// The parent task's brief as a comparison pins it.
struct Brief {
    task: String,
    company: String,
    project: String,
    title: String,
    description: String,
    criteria: Value,
    repository: Option<String>,
    revision: i32,
    state: String,
    origin: String,
    /// Digest of what both attempts receive: title, description, criteria and repository.
    input_digest: String,
    /// Digest of the pinned brief: the task, its revision and the inputs.
    digest: String,
}

fn input_digest(title: &str, description: &str, criteria: &Value, repo: Option<&str>) -> String {
    sha256(&json!(["comparison inputs v1", title, description, criteria, repo]).to_string())
}

async fn brief(tx: &mut Tx, task: &str, lock: bool) -> Result<Brief, Problem> {
    let sql = if lock {
        "SELECT id::text, company_id::text, project_id::text, title, description,
                acceptance_criteria::text AS criteria, repository_id::text, version, state, source
           FROM tasks WHERE id=$1::text::uuid FOR UPDATE"
    } else {
        "SELECT id::text, company_id::text, project_id::text, title, description,
                acceptance_criteria::text AS criteria, repository_id::text, version, state, source
           FROM tasks WHERE id=$1::text::uuid"
    };
    let r = sqlx::query(sql)
        .bind(task)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    let criteria: Value =
        serde_json::from_str(r.try_get("criteria")?).map_err(|_| Problem::Internal)?;
    let title: String = r.try_get("title")?;
    let description: String = r.try_get("description")?;
    let repository: Option<String> = r.try_get("repository_id")?;
    let revision: i32 = r.try_get("version")?;
    let inputs = input_digest(&title, &description, &criteria, repository.as_deref());
    let digest = sha256(&json!(["comparison brief v1", task, revision, inputs]).to_string());
    Ok(Brief {
        task: r.try_get("id")?,
        company: r.try_get("company_id")?,
        project: r.try_get("project_id")?,
        title,
        description,
        criteria,
        repository,
        revision,
        state: r.try_get("state")?,
        origin: r.try_get("source")?,
        input_digest: inputs,
        digest,
    })
}

impl Brief {
    fn dto(&self) -> Value {
        json!({"taskId": self.task, "revision": self.revision, "digest": self.digest,
            "title": self.title, "description": self.description, "criteria": self.criteria,
            "repositoryId": self.repository})
    }

    /// Why this task cannot be compared now (code, message), before any attempt is considered.
    async fn refusal(&self, tx: &mut Tx) -> Result<Option<(&'static str, String)>, Problem> {
        if self.origin == "comparison" {
            return Ok(Some((
                "comparison_unavailable",
                "This task is itself a comparison attempt; compare attempts at the task it came from.".into(),
            )));
        }
        if self.repository.is_none() {
            return Ok(Some((
                "comparison_unavailable",
                "Comparison needs a task with a repository: the selected result is published through the task's normal pull request path.".into(),
            )));
        }
        if self.state != "ready" {
            return Ok(Some((
                "comparison_unavailable",
                format!(
                    "Only a ready task can start a comparison; this one is {}.",
                    self.state.replacen('_', " ", 1)
                ),
            )));
        }
        let running: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM comparison_groups WHERE task_id=$1::text::uuid AND status='running')",
        )
        .bind(&self.task)
        .fetch_one(&mut **tx)
        .await?;
        if running {
            return Ok(Some((
                "comparison_group_running",
                "This task already has a running comparison. Select a result or stop it first."
                    .into(),
            )));
        }
        Ok(None)
    }
}

/// Outstanding reservations of running comparison attempts in a company (and project): each live
/// attempt's reservation less what its run already charged or holds.
const OUTSTANDING: &str = r#"SELECT coalesce(sum(greatest(a.reserved_micros - coalesce(sp.used, 0), 0)), 0)::bigint
  FROM comparison_attempts a
  JOIN comparison_groups g ON g.tenant_id = a.tenant_id AND g.id = a.group_id
  JOIN agent_runs r ON r.tenant_id = a.tenant_id AND r.id = a.run_id
  LEFT JOIN LATERAL (
    SELECT sum(CASE WHEN x.state = 'settled' THEN x.settled_micros
                    WHEN x.state IN ('held', 'ambiguous') THEN x.reserved_micros ELSE 0 END) AS used
      FROM model_spend_reservations x WHERE x.agent_run_id = a.run_id) sp ON true
 WHERE g.status <> 'stopped' AND r.state IN ('queued', 'running')
   AND g.company_id = $1::text::uuid AND ($2::text IS NULL OR g.project_id = $2::text::uuid)
   AND ($3::text IS NULL OR g.id <> $3::text::uuid)"#;

/// The joint headroom: the lowest of the project's monthly remainder and the company's rolling
/// remainder, each less the outstanding reservations of other running comparisons. `None`: no
/// limit applies.
async fn headroom(
    tx: &mut Tx,
    company: &str,
    project: &str,
    except: Option<&str>,
) -> Result<Option<(&'static str, i64)>, Problem> {
    let outstanding = |scope: Option<&str>| {
        sqlx::query_scalar::<_, i64>(OUTSTANDING)
            .bind(company.to_owned())
            .bind(scope.map(str::to_owned))
            .bind(except.map(str::to_owned))
    };
    let project_left: Option<i64> = sqlx::query_scalar(
        "SELECT l.limit_micros - coalesce(m.settled_micros,0) - coalesce(m.held_micros,0)
           FROM project_spend_limits l
           LEFT JOIN project_spend_months m ON m.project_id=l.project_id
                AND m.month=date_trunc('month', now() AT TIME ZONE 'UTC')::date
          WHERE l.project_id=$1::text::uuid AND l.limit_micros IS NOT NULL
            AND l.effective_month <= date_trunc('month', now() AT TIME ZONE 'UTC')::date",
    )
    .bind(project)
    .fetch_optional(&mut **tx)
    .await?
    .flatten();
    let project_left = match project_left {
        Some(left) => Some(left - outstanding(Some(project)).fetch_one(&mut **tx).await?),
        None => None,
    };
    let rolling: Option<i64> = sqlx::query_scalar(
        "SELECT rolling_24h_micros FROM company_admission_limits
          WHERE company_id=$1::text::uuid AND expires_at > clock_timestamp()",
    )
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?;
    let company_left = match rolling {
        Some(rolling) => {
            let used: i64 = sqlx::query_scalar(
                r#"SELECT coalesce(sum(CASE
                    WHEN s.state = 'admitted' THEN greatest(s.reserved_micros, s.settled_micros + s.outstanding_micros)
                    WHEN s.state = 'reconciliation_required' THEN s.settled_micros + s.outstanding_micros
                    WHEN s.settled_at > clock_timestamp() - interval '24 hours' THEN s.settled_micros
                    ELSE 0 END), 0)::bigint
                   FROM admission_reservations s JOIN admission_requests q ON q.id=s.request_id
                  WHERE q.company_id=$1::text::uuid AND s.resource_kind='spend'"#,
            )
            .bind(company)
            .fetch_one(&mut **tx)
            .await?;
            Some(rolling - used - outstanding(None).fetch_one(&mut **tx).await?)
        }
        None => None,
    };
    Ok(match (project_left, company_left) {
        (Some(p), Some(c)) if c < p => Some(("company", c)),
        (Some(p), _) => Some(("project", p)),
        (None, Some(c)) => Some(("company", c)),
        (None, None) => None,
    })
}

fn headroom_dto(h: Option<(&'static str, i64)>, required: i64) -> Value {
    json!({
        "bound": h.map(|h| h.0),
        "remainingMicros": h.map(|h| h.1),
        "requiredMicros": required,
        "sufficient": h.is_none_or(|h| h.1 >= required),
    })
}

fn insufficient(h: Option<(&'static str, i64)>, required: i64) -> Option<String> {
    let (bound, left) = h?;
    (left < required).then(|| {
        format!(
            "Both attempts need {required} micro-dollars reserved together, but the {bound} has {} left after other comparisons' reservations. Lower the caps or raise the {bound} limit. Nothing was reserved or started.",
            left.max(0)
        )
    })
}

/// ADR-0246 hook for the ordinary start path: a comparison attempt's task runs only its attempt.
pub(in crate::resources) async fn refuse_child_start(
    tx: &mut Tx,
    task: &str,
) -> Result<(), Problem> {
    let origin: Option<String> =
        sqlx::query_scalar("SELECT source FROM tasks WHERE id=$1::text::uuid")
            .bind(task)
            .fetch_optional(&mut **tx)
            .await?;
    if origin.as_deref() == Some("comparison") {
        return Err(coded(
            "comparison_attempt_isolated",
            "This task is a comparison attempt; it runs only its own attempt. Start work on the task it compares instead. Nothing was started.",
        ));
    }
    Ok(())
}

/// ADR-0246 hook for starting from files (ADR-0161): whether `run`, a run of another task, may
/// be the source of a start of `task` — the selected attempt of a comparison group of that task.
/// `Ok(None)`: the run is not a comparison attempt. `Ok(Some(digest))`: it is the selected
/// attempt; its files must still hold the selected output digest. Every other case is refused.
pub(in crate::resources) async fn publication_source(
    tx: &mut Tx,
    task: &str,
    run: &str,
) -> Result<Option<String>, Problem> {
    let row = sqlx::query(
        "SELECT g.task_id::text AS task, g.status, s.run_id::text AS winner, s.output_digest
           FROM comparison_attempts a
           JOIN comparison_groups g ON g.tenant_id=a.tenant_id AND g.id=a.group_id
           LEFT JOIN comparison_selections s ON s.tenant_id=g.tenant_id AND s.group_id=g.id
          WHERE a.run_id=$1::text::uuid FOR SHARE OF g",
    )
    .bind(run)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(row) = row else { return Ok(None) };
    if row.try_get::<&str, _>("task")? != task {
        return Err(coded(
            "comparison_attempt_isolated",
            "That run is a comparison attempt of another task. An attempt's files enter only the task it was compared for, as its selected result. Nothing was started.",
        ));
    }
    if row.try_get::<&str, _>("status")? == "stopped" {
        return Err(coded(
            "comparison_group_stopped",
            "That comparison was stopped, so none of its results is published. Nothing was started.",
        ));
    }
    if row.try_get::<Option<&str>, _>("winner")? != Some(run) {
        return Err(coded(
            "comparison_not_selected",
            "Only the selected attempt of a comparison is published, and this attempt is not it. Nothing was started.",
        ));
    }
    Ok(row.try_get("output_digest")?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifiers_and_digests_are_strict() {
        assert!(client_id("cmp-00001") && !client_id("short") && !client_id("bad id 0001"));
        assert!(digest(&sha256("x")) && !digest("sha256:ABC") && !digest("md5:00"));
        assert_eq!((label(1), label(2)), ("A", "B"));
    }

    #[test]
    fn the_input_digest_covers_every_input_and_nothing_else() {
        let c = json!(["Tests pass"]);
        let a = input_digest("T", "D", &c, Some("r"));
        assert_eq!(a, input_digest("T", "D", &c, Some("r")));
        assert_ne!(a, input_digest("T2", "D", &c, Some("r")));
        assert_ne!(a, input_digest("T", "D2", &c, Some("r")));
        assert_ne!(a, input_digest("T", "D", &json!(["Other"]), Some("r")));
        assert_ne!(a, input_digest("T", "D", &c, None));
    }

    #[test]
    fn headroom_names_the_binding_bound() {
        assert!(insufficient(None, 10).is_none());
        assert!(insufficient(Some(("project", 10)), 10).is_none());
        let why = insufficient(Some(("project", 9)), 10).unwrap();
        assert!(why.contains("project has 9 left"));
        assert!(
            insufficient(Some(("company", -5)), 1)
                .unwrap()
                .contains("company has 0 left")
        );
        assert_eq!(headroom_dto(None, 5)["sufficient"], true);
        assert_eq!(headroom_dto(Some(("company", 4)), 5)["sufficient"], false);
    }
}
