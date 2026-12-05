//! ADR-0216: one AI employee's runs across every project of its company, newest first, with
//! totals over all of them. A read under `run.read`; tenant RLS on `agent_runs`, `agents`,
//! `tasks` and `projects` decides what exists for the caller, exactly as for the project
//! dashboard's recent runs (an agent of another tenant is 404, like any record).
use super::{Position, TenantScope, input, query, scope, uuid_param};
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
    Router::new().route("/v1/agents/{agent_id}/runs", get(handler))
}

const PAGE: &str = r#"SELECT r.id::text AS id, r.created_at::text AS cursor_ts, json_build_object(
    'id',r.id,'projectId',p.id,'projectName',p.name,'taskId',t.id,'taskTitle',t.title,
    'state',r.state,'outcome',r.outcome,'usage',r.usage,'failureReason',r.failure_reason,
    'createdAt',to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'endedAt',to_char(r.ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text AS item
  FROM agent_runs r JOIN tasks t ON t.id=r.task_id JOIN projects p ON p.id=r.project_id
 WHERE r.tenant_id=$1::text::uuid AND r.agent_id=$2::text::uuid
   AND ($3::text IS NULL OR (r.created_at,r.id)<($3::text::timestamptz,$4::text::uuid))
 ORDER BY r.created_at DESC,r.id DESC LIMIT $5"#;

/// Totals over every run of the agent (not only the page). A run counts as succeeded when the
/// AI employee finished (`completed_unverified`: nothing is accepted until a person reviews it),
/// as failed when its state is `failed`. The average covers ended runs only, queue to end.
const TOTALS: &str = r#"SELECT json_build_object(
    'runs',count(*),
    'succeeded',count(*) FILTER (WHERE outcome='completed_unverified'),
    'failed',count(*) FILTER (WHERE state='failed'),
    'cancelled',count(*) FILTER (WHERE state='cancelled'),
    'live',count(*) FILTER (WHERE state IN ('queued','running')),
    'ended',count(*) FILTER (WHERE ended_at IS NOT NULL),
    'averageSeconds',round(avg(extract(epoch FROM ended_at-created_at)) FILTER (WHERE ended_at IS NOT NULL))::bigint,
    'promptTokens',coalesce(sum((usage->>'promptTokens')::bigint),0),
    'completionTokens',coalesce(sum((usage->>'completionTokens')::bigint),0),
    'costMicros',coalesce(sum((usage->>'costMicros')::bigint),0),
    'projects',count(DISTINCT project_id))::text
  FROM agent_runs WHERE tenant_id=$1::text::uuid AND agent_id=$2::text::uuid"#;

struct Filters {
    cursor: Option<String>,
    limit: i64,
}

fn filters(raw: &str) -> Result<Filters, Problem> {
    let fields = query::fields(raw);
    let mut errors = Vec::new();
    let cursor = match fields.get("cursor") {
        Some(Value::String(s)) if s.is_empty() => {
            errors.push(issue(
                "cursor",
                "Too small: expected string to have >=1 characters",
            ));
            None
        }
        Some(Value::String(s)) if s.chars().count() > 512 => {
            errors.push(issue(
                "cursor",
                "Too big: expected string to have <=512 characters",
            ));
            None
        }
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => {
            errors.push(issue(
                "cursor",
                "Invalid input: expected string, received array",
            ));
            None
        }
        None => None,
    };
    let limit = query::integer(&fields, "limit", 25, 1, Some(100), &mut errors);
    input::check_keys(&fields, &["cursor", "limit"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Filters { cursor, limit })
}

async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(agent): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    page(&app, &headers, &agent, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn page(app: &App, headers: &HeaderMap, agent: &str, raw: &str) -> Result<Response, Problem> {
    let mut ctx: TenantScope = scope(app, headers, None, "run.read").await?;
    let agent = uuid_param("agentId", agent)?;
    let q = filters(raw)?;
    // The cursor is bound to the tenant and the agent: it cannot page another list.
    let list = format!("agent-runs:{}:{agent}", ctx.tenant);
    let after: Option<Position> = q
        .cursor
        .as_deref()
        .map(|t| {
            app.cursors
                .open(&list, t)
                .and_then(|v| serde_json::from_str(&v).ok())
                .ok_or(Problem::Cursor)
        })
        .transpose()?;
    sqlx::query("SELECT 1 FROM agents WHERE id=$1::text::uuid")
        .bind(&agent)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let rows = sqlx::query(PAGE)
        .bind(&ctx.tenant)
        .bind(&agent)
        .bind(after.as_ref().map(|p| &p.ts))
        .bind(after.as_ref().map(|p| &p.id))
        .bind(q.limit + 1)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let totals: String = sqlx::query_scalar(TOTALS)
        .bind(&ctx.tenant)
        .bind(&agent)
        .fetch_one(&mut *ctx.tx)
        .await?;
    ctx.tx.commit().await?;
    let limit = q.limit as usize;
    let mut items = Vec::with_capacity(rows.len().min(limit));
    for row in rows.iter().take(limit) {
        let mut item: Value =
            serde_json::from_str(row.try_get("item")?).map_err(|_| Problem::Internal)?;
        // Runs queued before cost accounting carry no cost; the dashboard reads them as 0 too.
        if item["usage"]["costMicros"].is_null() {
            item["usage"]["costMicros"] = json!(0);
        }
        items.push(item);
    }
    let next = if rows.len() > limit {
        let last = &rows[limit - 1];
        let pos = Position {
            ts: last.try_get("cursor_ts")?,
            id: last.try_get("id")?,
        };
        Some(app.cursors.seal(
            &list,
            &serde_json::to_string(&pos).map_err(|_| Problem::Internal)?,
        ))
    } else {
        None
    };
    let totals: Value = serde_json::from_str(&totals).map_err(|_| Problem::Internal)?;
    Ok(
        Entity(json!({"agentId":agent,"items":items,"nextCursor":next,"totals":totals}))
            .into_response(),
    )
}

#[cfg(test)]
mod tests {
    use super::filters;

    #[test]
    fn pages_with_the_shared_list_query() {
        let Ok(q) = filters("") else {
            panic!("default page refused")
        };
        assert_eq!((q.cursor, q.limit), (None, 25));
        let Ok(q) = filters("limit=100&cursor=abc") else {
            panic!("valid page refused")
        };
        assert_eq!((q.cursor.as_deref(), q.limit), (Some("abc"), 100));
    }

    #[test]
    fn refuses_bad_limits_cursors_and_unknown_keys() {
        for raw in [
            "limit=0",
            "limit=101",
            "limit=1.5",
            "limit=x",
            "cursor=",
            "cursor=a&cursor=b",
            "project=00000000-0000-4000-8000-000000000000",
        ] {
            assert!(filters(raw).is_err(), "{raw} should be refused");
        }
        assert!(filters(&format!("cursor={}", "a".repeat(513))).is_err());
    }
}
