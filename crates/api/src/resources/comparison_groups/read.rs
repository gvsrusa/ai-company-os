//! Reading comparison groups (any active member with `run.read`, as the task's runs).
//!
//! - `GET /v1/tasks/{task_id}/comparison-groups`: the task's groups, newest first.
//! - `GET /v1/comparison-groups/{group_id}`: the pinned brief, both attempts side by side (run
//!   state, reservation and actual spend, output manifest and last test), per-path differences,
//!   the selection and the publication receipts.
//! - `GET …/attempts/{attempt_id}/evidence`: one attempt's final files. The reader's first open
//!   of the attempt at its current output digest is recorded; a selector must have opened the
//!   attempt they select.
use super::{label, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{TenantScope, file_starts},
};
use axum::{
    extract::{Extension, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};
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

const ATTEMPTS: &str = concat!(
    r#"SELECT a.id::text, a.ordinal, a.agent_id::text, ag.name AS agent_name, r.model_routes,
       a.child_task_id::text, a.run_id::text, r.state AS run_state, r.outcome, r.failure_reason, "#,
    iso!("r.created_at"),
    " AS run_created_at, ",
    iso!("r.ended_at"),
    r#" AS run_ended_at, a.staging_namespace, a.input_digest, a.reserved_micros,
       coalesce(sp.settled, 0)::bigint AS settled, coalesce(sp.held, 0)::bigint AS held,
       coalesce(sp.ambiguous, 0)::bigint AS ambiguous, coalesce(sp.calls, 0)::int AS calls
  FROM comparison_attempts a
  JOIN agent_runs r ON r.tenant_id = a.tenant_id AND r.id = a.run_id
  LEFT JOIN agents ag ON ag.tenant_id = a.tenant_id AND ag.id = a.agent_id
  LEFT JOIN LATERAL (
    SELECT sum(x.settled_micros) FILTER (WHERE x.state = 'settled') AS settled,
           sum(x.reserved_micros) FILTER (WHERE x.state = 'held') AS held,
           sum(x.reserved_micros) FILTER (WHERE x.state = 'ambiguous') AS ambiguous,
           count(*) AS calls
      FROM model_spend_reservations x WHERE x.agent_run_id = a.run_id) sp ON true
 WHERE a.group_id = $1::text::uuid AND ($2::text IS NULL OR a.id = $2::text::uuid)
 ORDER BY a.ordinal"#
);

/// One attempt as shown side by side, with its output manifest (files kept for differences).
async fn attempt(tx: &mut super::Tx, r: &sqlx::postgres::PgRow) -> Result<(Value, Value), Problem> {
    let run: String = r.try_get("run_id")?;
    let ordinal: i16 = r.try_get("ordinal")?;
    let m = file_starts::manifest(tx, &run).await?;
    let files = m["files"].as_array().cloned().unwrap_or_default();
    let digest = m["manifestDigest"].as_str().map(str::to_owned);
    let opened: bool = match &digest {
        Some(d) => sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM comparison_evidence_opens
              WHERE attempt_id=$1::text::uuid AND opened_by=auth.current_user_id() AND output_digest=$2)",
        )
        .bind(r.try_get::<&str, _>("id")?)
        .bind(d)
        .fetch_one(&mut **tx)
        .await?,
        None => false,
    };
    let output = json!({
        "eligible": m["eligible"] == true,
        "refusal": m["refusal"],
        "terminal": m["terminal"],
        "manifestDigest": digest,
        "baseSha": m["baseSha"],
        "fileCount": files.len(),
        "totalBytes": m["totalBytes"].as_i64().unwrap_or(0),
        "lastTest": m["lastTest"],
    });
    let dto = json!({
        "id": r.try_get::<&str,_>("id")?,
        "ordinal": ordinal,
        "label": label(ordinal),
        "employee": {"id": r.try_get::<&str,_>("agent_id")?,
            "name": r.try_get::<Option<&str>,_>("agent_name")?},
        "modelRoutes": r.try_get::<Vec<String>,_>("model_routes")?,
        "childTaskId": r.try_get::<&str,_>("child_task_id")?,
        "run": {"id": run, "state": r.try_get::<&str,_>("run_state")?,
            "outcome": r.try_get::<Option<&str>,_>("outcome")?,
            "failureReason": r.try_get::<Option<&str>,_>("failure_reason")?,
            "createdAt": r.try_get::<&str,_>("run_created_at")?,
            "endedAt": r.try_get::<Option<&str>,_>("run_ended_at")?},
        "stagingNamespace": r.try_get::<&str,_>("staging_namespace")?,
        "inputDigest": r.try_get::<&str,_>("input_digest")?,
        "spend": {"reservedMicros": r.try_get::<i64,_>("reserved_micros")?,
            "settledMicros": r.try_get::<i64,_>("settled")?,
            "heldMicros": r.try_get::<i64,_>("held")?,
            "ambiguousMicros": r.try_get::<i64,_>("ambiguous")?,
            "calls": r.try_get::<i32,_>("calls")?},
        "output": output,
        "openedByViewer": opened,
    });
    Ok((dto, Value::Array(files)))
}

fn side(f: &Value) -> Value {
    json!({"sha256": f["sha256"], "bytes": f["bytes"].as_i64().unwrap_or(0),
        "deleted": f["deleted"] == true})
}

/// Per-path differences between the two attempts' final files: changed paths first, then paths
/// only one attempt touched, then identical ones; by path within each.
pub(super) fn differences(a: &[Value], b: &[Value]) -> Vec<Value> {
    let index = |files: &[Value]| {
        files
            .iter()
            .filter_map(|f| f["path"].as_str().map(|p| (p.to_owned(), f.clone())))
            .collect::<Map<String, Value>>()
    };
    let (ia, ib) = (index(a), index(b));
    let mut paths: Vec<&String> = ia.keys().chain(ib.keys()).collect();
    paths.sort();
    paths.dedup();
    let mut out: Vec<(u8, Value)> = paths
        .into_iter()
        .map(|p| {
            let (fa, fb) = (ia.get(p), ib.get(p));
            let status = match (fa, fb) {
                (Some(x), Some(y))
                    if x["sha256"] == y["sha256"]
                        && (x["deleted"] == true) == (y["deleted"] == true) =>
                {
                    "same"
                }
                (Some(_), Some(_)) => "different",
                (Some(_), None) => "only_a",
                _ => "only_b",
            };
            let rank = match status {
                "different" => 0,
                "same" => 2,
                _ => 1,
            };
            (
                rank,
                json!({"path": p, "a": fa.map(side), "b": fb.map(side), "status": status}),
            )
        })
        .collect();
    out.sort_by(|x, y| {
        x.0.cmp(&y.0)
            .then_with(|| x.1["path"].as_str().cmp(&y.1["path"].as_str()))
    });
    out.into_iter().map(|(_, v)| v).collect()
}

pub(super) async fn group(ctx: &mut TenantScope, group: &str) -> Result<Value, Problem> {
    let g = sqlx::query(concat!(
        r#"SELECT g.id::text, g.company_id::text, g.project_id::text, g.task_id::text, g.brief_revision,
           g.brief_digest, g.criteria::text AS criteria, g.input_digest, g.cap_micros, g.status, g.revision,
           g.created_by::text, "#,
        iso!("g.created_at"),
        " AS created_at, g.stopped_by::text, ",
        iso!("g.stopped_at"),
        r#" AS stopped_at, g.stop_reason, t.title, t.version AS current_revision, t.repository_id::text,
           comparison_selector(g.tenant_id, g.task_id) AS selector,
           comparison_stopper(g.tenant_id, g.id) AS stopper
      FROM comparison_groups g JOIN tasks t ON t.tenant_id = g.tenant_id AND t.id = g.task_id
     WHERE g.id = $1::text::uuid"#
    ))
    .bind(group)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let rows = sqlx::query(ATTEMPTS)
        .bind(group)
        .bind(None::<String>)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let mut attempts = vec![];
    let mut files = vec![];
    for r in &rows {
        let (dto, f) = attempt(&mut ctx.tx, r).await?;
        attempts.push(dto);
        files.push(f.as_array().cloned().unwrap_or_default());
    }
    let differences = match files.as_slice() {
        [a, b] => differences(a, b),
        _ => vec![],
    };
    let selection = sqlx::query(concat!(
        r#"SELECT s.id::text, s.attempt_id::text, a.ordinal, s.run_id::text, s.group_revision, s.terminal_seq,
           s.output_digest, s.rationale, s.selected_by::text, "#,
        iso!("s.created_at"),
        r#" AS created_at FROM comparison_selections s
      JOIN comparison_attempts a ON a.tenant_id = s.tenant_id AND a.id = s.attempt_id
     WHERE s.group_id = $1::text::uuid"#
    ))
    .bind(group)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .map(|s| -> Result<Value, Problem> {
        Ok(json!({
            "id": s.try_get::<&str,_>("id")?,
            "attemptId": s.try_get::<&str,_>("attempt_id")?,
            "label": label(s.try_get::<i16,_>("ordinal")?),
            "runId": s.try_get::<&str,_>("run_id")?,
            "groupRevision": s.try_get::<i32,_>("group_revision")?,
            "terminalSeq": s.try_get::<i32,_>("terminal_seq")?,
            "outputDigest": s.try_get::<&str,_>("output_digest")?,
            "rationale": s.try_get::<Option<&str>,_>("rationale")?,
            "selectedBy": s.try_get::<&str,_>("selected_by")?,
            "selectedAt": s.try_get::<&str,_>("created_at")?,
        }))
    })
    .transpose()?;
    let publications: Vec<Value> = sqlx::query(concat!(
        r#"SELECT p.id::text, p.selection_id::text, p.task_id::text, p.publication_run_id::text,
           r.state, p.output_digest, p.created_by::text, "#,
        iso!("p.created_at"),
        r#" AS created_at FROM comparison_publications p
      JOIN agent_runs r ON r.tenant_id = p.tenant_id AND r.id = p.publication_run_id
     WHERE p.group_id = $1::text::uuid ORDER BY p.created_at, p.id"#
    ))
    .bind(group)
    .fetch_all(&mut *ctx.tx)
    .await?
    .iter()
    .map(|p| -> Result<Value, Problem> {
        Ok(json!({
            "id": p.try_get::<&str,_>("id")?,
            "selectionId": p.try_get::<&str,_>("selection_id")?,
            "taskId": p.try_get::<&str,_>("task_id")?,
            "runId": p.try_get::<&str,_>("publication_run_id")?,
            "runState": p.try_get::<&str,_>("state")?,
            "outputDigest": p.try_get::<&str,_>("output_digest")?,
            "createdBy": p.try_get::<&str,_>("created_by")?,
            "createdAt": p.try_get::<&str,_>("created_at")?,
        }))
    })
    .collect::<Result<_, _>>()?;
    let status: String = g.try_get("status")?;
    let criteria: Value =
        serde_json::from_str(g.try_get("criteria")?).map_err(|_| Problem::Internal)?;
    let writer = aicos_authz::can(&ctx.role, "run.start");
    Ok(json!({
        "id": g.try_get::<&str,_>("id")?,
        "companyId": g.try_get::<&str,_>("company_id")?,
        "projectId": g.try_get::<&str,_>("project_id")?,
        "taskId": g.try_get::<&str,_>("task_id")?,
        "brief": {"revision": g.try_get::<i32,_>("brief_revision")?,
            "digest": g.try_get::<&str,_>("brief_digest")?,
            "title": g.try_get::<&str,_>("title")?,
            "criteria": criteria,
            "currentRevision": g.try_get::<i32,_>("current_revision")?,
            "repositoryId": g.try_get::<Option<&str>,_>("repository_id")?},
        "inputDigest": g.try_get::<&str,_>("input_digest")?,
        "capMicros": g.try_get::<i64,_>("cap_micros")?,
        "status": status,
        "revision": g.try_get::<i32,_>("revision")?,
        "createdBy": g.try_get::<&str,_>("created_by")?,
        "createdAt": g.try_get::<&str,_>("created_at")?,
        "stoppedBy": g.try_get::<Option<&str>,_>("stopped_by")?,
        "stoppedAt": g.try_get::<Option<&str>,_>("stopped_at")?,
        "stopReason": g.try_get::<Option<&str>,_>("stop_reason")?,
        "attempts": attempts,
        "differences": differences,
        "selection": selection,
        "publications": publications,
        "viewer": {
            "canSelect": status == "running" && writer && g.try_get::<bool,_>("selector")?,
            "canStop": status != "stopped" && writer && g.try_get::<bool,_>("stopper")?,
            "canPublish": status == "selected" && writer,
        },
    }))
}

pub(super) async fn one(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(group): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let group = uuid_param("groupId", &group)?;
        let dto = super::read::group(&mut ctx, &group).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let task = uuid_param("taskId", &task)?;
        sqlx::query("SELECT 1 FROM tasks WHERE id=$1::text::uuid")
            .bind(&task)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        let raw: String = sqlx::query_scalar(concat!(
            r#"SELECT coalesce(json_agg(json_build_object(
                 'id', g.id, 'status', g.status, 'revision', g.revision, 'capMicros', g.cap_micros,
                 'createdAt', "#,
            iso!("g.created_at"),
            r#",
                 'selectedLabel', (SELECT CASE a.ordinal WHEN 1 THEN 'A' ELSE 'B' END
                                     FROM comparison_selections s JOIN comparison_attempts a ON a.id = s.attempt_id
                                    WHERE s.group_id = g.id),
                 'attempts', (SELECT json_agg(json_build_object(
                                 'label', CASE a.ordinal WHEN 1 THEN 'A' ELSE 'B' END,
                                 'employeeName', ag.name, 'runState', r.state) ORDER BY a.ordinal)
                                FROM comparison_attempts a JOIN agent_runs r ON r.id = a.run_id
                                LEFT JOIN agents ag ON ag.id = a.agent_id WHERE a.group_id = g.id)
               ) ORDER BY g.created_at DESC, g.id DESC), '[]')::text
              FROM comparison_groups g WHERE g.task_id = $1::text::uuid"#
        ))
        .bind(&task)
        .fetch_one(&mut *ctx.tx)
        .await?;
        let groups: Value = serde_json::from_str(&raw).map_err(|_| Problem::Internal)?;
        let can = aicos_authz::can(&ctx.role, "run.start");
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({"taskId": task, "groups": groups, "viewer": {"canCreate": can}}))
                .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn evidence(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((group, attempt_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let group = uuid_param("groupId", &group)?;
        let attempt_id = uuid_param("attemptId", &attempt_id)?;
        let rows = sqlx::query(ATTEMPTS)
            .bind(&group)
            .bind(&attempt_id)
            .fetch_all(&mut *ctx.tx)
            .await?;
        let r = rows.first().ok_or(Problem::Missing)?;
        let (before, files) = attempt(&mut ctx.tx, r).await?;
        if let Some(d) = before["output"]["manifestDigest"].as_str() {
            sqlx::query(
                "INSERT INTO comparison_evidence_opens (tenant_id, company_id, group_id, attempt_id, output_digest, opened_by)
                 SELECT a.tenant_id, a.company_id, a.group_id, a.id, $2, auth.current_user_id()
                   FROM comparison_attempts a WHERE a.id=$1::text::uuid
                 ON CONFLICT DO NOTHING",
            )
            .bind(&attempt_id)
            .bind(d)
            .execute(&mut *ctx.tx)
            .await?;
        }
        // Re-read so the attempt shows the open just recorded.
        let (dto, _) = attempt(&mut ctx.tx, r).await?;
        let files: Vec<Value> = files
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default()
            .iter()
            .map(|f| {
                json!({"path": f["path"], "sha256": f["sha256"],
                    "bytes": f["bytes"].as_i64().unwrap_or(0), "deleted": f["deleted"] == true,
                    "writes": f["writes"].as_i64().unwrap_or(0), "lastSeq": f["lastSeq"]})
            })
            .collect();
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({"groupId": group, "attempt": dto, "files": files})).into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::differences;
    use serde_json::json;

    #[test]
    fn differences_rank_changed_then_one_sided_then_same() {
        let a = vec![
            json!({"path": "src/a.rs", "sha256": "sha256:1", "bytes": 3}),
            json!({"path": "README.md", "sha256": "sha256:2", "bytes": 4}),
            json!({"path": "only-a.txt", "sha256": "sha256:3", "bytes": 1}),
        ];
        let b = vec![
            json!({"path": "src/a.rs", "sha256": "sha256:9", "bytes": 5}),
            json!({"path": "README.md", "sha256": "sha256:2", "bytes": 4}),
            json!({"path": "gone.txt", "sha256": "sha256:4", "bytes": 0, "deleted": true}),
        ];
        let d = differences(&a, &b);
        let got: Vec<(&str, &str)> = d
            .iter()
            .map(|v| (v["path"].as_str().unwrap(), v["status"].as_str().unwrap()))
            .collect();
        assert_eq!(
            got,
            vec![
                ("src/a.rs", "different"),
                ("gone.txt", "only_b"),
                ("only-a.txt", "only_a"),
                ("README.md", "same"),
            ]
        );
        assert_eq!(d[1]["b"]["deleted"], true);
        assert!(d[1]["a"].is_null());
    }
}
