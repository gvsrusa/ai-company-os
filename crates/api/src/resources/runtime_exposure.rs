//! ADR-0204: which of a company's runs executed one runtime component (sandbox image, test
//! runner, container engine, container runtime, host kernel), newest first, so an operator who
//! retired it can list the affected runs. Read under the member's RLS scope.
use super::{input, query, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::issue,
};
use axum::{
    Router,
    extract::{Extension, Path, RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use sqlx::Row;

pub fn router() -> Router<App> {
    Router::new().route("/v1/companies/{company_id}/runtime-exposure", get(handle))
}

const PAGE: &str = r#"SELECT c.run_id::text AS run, r.task_id::text AS task, r.state,
    array_agg(DISTINCT c.executor ORDER BY c.executor) AS executors,
    count(*)::int AS executions,
    max(c.recorded_at)::text AS last,
    to_char(max(c.recorded_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_iso
    FROM run_runtime_components c
    JOIN agent_runs r ON r.tenant_id = c.tenant_id AND r.id = c.run_id
    WHERE c.company_id = $1::text::uuid AND c.kind = $2 AND c.version = $3
    GROUP BY c.run_id, r.task_id, r.state
    HAVING $4::text IS NULL OR (max(c.recorded_at), c.run_id) < ($4::text::timestamptz, $5::text::uuid)
    ORDER BY max(c.recorded_at) DESC, c.run_id DESC
    LIMIT $6"#;

async fn exposure(
    app: &App,
    headers: &HeaderMap,
    company: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "run.read").await?;
    let company = uuid_param("companyId", company)?;
    let fields = query::fields(raw);
    let mut errors = Vec::new();
    let kind = match fields.get("kind").and_then(Value::as_str) {
        Some(k) if aicos_sandbox::runtime::KINDS.contains(&k) => Some(k.to_owned()),
        _ => {
            errors.push(issue(
                "kind",
                &format!(
                    "Invalid option: expected one of {}",
                    aicos_sandbox::runtime::KINDS
                        .map(|k| format!("\"{k}\""))
                        .join("|")
                ),
            ));
            None
        }
    };
    let version = match fields.get("version").and_then(Value::as_str) {
        Some(v) if (1..=300).contains(&v.chars().count()) && !v.chars().any(char::is_control) => {
            Some(v.to_owned())
        }
        _ => {
            errors.push(issue(
                "version",
                "Give the exact version (1 to 300 characters)",
            ));
            None
        }
    };
    let cursor = match fields.get("cursor") {
        None => None,
        Some(Value::String(s)) if (1..=512).contains(&s.len()) => Some(s.clone()),
        Some(_) => {
            errors.push(issue("cursor", "Invalid cursor"));
            None
        }
    };
    let limit = query::integer(&fields, "limit", 50, 1, Some(100), &mut errors);
    input::check_keys(
        &fields,
        &["kind", "version", "cursor", "limit"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (kind, version) = (
        kind.ok_or(Problem::Internal)?,
        version.ok_or(Problem::Internal)?,
    );
    let list_scope = format!(
        "runtime-exposure\n{}\n{company}\n{kind}\n{version}",
        ctx.tenant
    );
    let after = cursor
        .map(|token| {
            app.cursors
                .open(&list_scope, &token)
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .and_then(|v| {
                    let at = v["at"].as_str()?.to_owned();
                    let run = v["run"].as_str().filter(|r| super::valid_dto_uuid(r))?;
                    Some((at, run.to_owned()))
                })
                .ok_or(Problem::Cursor)
        })
        .transpose()?;
    sqlx::query("SELECT 1 FROM companies WHERE id=$1::text::uuid")
        .bind(&company)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let rows = sqlx::query(PAGE)
        .bind(&company)
        .bind(&kind)
        .bind(&version)
        .bind(after.as_ref().map(|a| &a.0))
        .bind(after.as_ref().map(|a| &a.1))
        .bind(limit + 1)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let more = rows.len() > limit as usize;
    let mut items = Vec::new();
    let mut last = None;
    for r in rows.iter().take(limit as usize) {
        let run: &str = r.try_get("run")?;
        last = Some(json!({"at": r.try_get::<&str,_>("last")?, "run": run}));
        items.push(json!({
            "runId": run,
            "taskId": r.try_get::<&str,_>("task")?,
            "state": r.try_get::<&str,_>("state")?,
            "executors": r.try_get::<Vec<String>,_>("executors")?,
            "executions": r.try_get::<i32,_>("executions")?,
            "lastExecutedAt": r.try_get::<&str,_>("last_iso")?,
        }));
    }
    let retirement = sqlx::query(
        r#"SELECT reason, to_char(retired_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
           FROM runtime_retirements WHERE kind=$1 AND version=$2 AND unretired_at IS NULL"#,
    )
    .bind(&kind)
    .bind(&version)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .map(|r| -> Result<Value, Problem> {
        Ok(json!({"reason": r.try_get::<&str,_>("reason")?, "retiredAt": r.try_get::<&str,_>("at")?}))
    })
    .transpose()?;
    ctx.tx.commit().await?;
    let next = last
        .filter(|_| more)
        .map(|l| app.cursors.seal(&list_scope, &l.to_string()));
    Ok(Entity(json!({
        "companyId": company,
        "kind": kind,
        "version": version,
        "retirement": retirement,
        "items": items,
        "nextCursor": next,
    }))
    .into_response())
}

async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    exposure(&app, &headers, &company, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|e| e.response(&id))
}
