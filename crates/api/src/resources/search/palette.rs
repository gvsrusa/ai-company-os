//! Search the tenant-visible records in each permitted kind. Each query orders and limits
//! its own candidates before mixed results are ranked at millisecond precision.
use super::*;
use chrono::{DateTime, SecondsFormat, Utc};
use std::cmp::Ordering;
mod input;
mod output;
use input::{KINDS, Query};

pub(super) async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tenant): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    search(&app, &headers, &tenant, raw.as_deref().unwrap_or_default())
        .await
        .unwrap_or_else(|p| p.response(&id))
}
fn rank(item: &Value) -> usize {
    [
        "exact",
        "prefix",
        "contains",
        "criterion",
        "description",
        "outcome",
        "state",
    ]
    .iter()
    .position(|k| item["match"] == *k)
    .unwrap_or(7)
}
fn compare(a: &Value, b: &Value) -> Ordering {
    a["identifier"]
        .is_null()
        .cmp(&b["identifier"].is_null())
        .then_with(|| rank(a).cmp(&rank(b)))
        .then_with(|| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()))
        .then_with(|| b["id"].as_str().cmp(&a["id"].as_str()))
}
async fn search(
    app: &App,
    headers: &HeaderMap,
    tenant: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, Some(tenant), "company.read").await?;
    let q = Query::parse(raw)?;
    let scope = q.scope(&ctx.tenant);
    let offset = match q.cursor.as_deref() {
        None => 0,
        Some(cursor) => {
            let pos: Value = app
                .cursors
                .open(&scope, cursor)
                .and_then(|p| serde_json::from_str(&p).ok())
                .ok_or(Problem::Cursor)?;
            let n = pos["id"]
                .as_str()
                .map(crate::resources::js_number)
                .ok_or(Problem::Cursor)?;
            if pos["ts"] != "offset" || n.fract() != 0. || !(0.0..100.0).contains(&n) {
                return Err(Problem::Cursor);
            }
            n as usize
        }
    };
    sqlx::query("SET LOCAL statement_timeout='2s'")
        .execute(&mut *ctx.tx)
        .await?;
    if let Some(project) = &q.project {
        visible(&mut ctx, project).await?
    }
    let take = if q.kind.is_some() {
        q.limit + 1
    } else {
        q.limit.min(5)
    };
    let mut items = vec![];
    for &kind in KINDS {
        if !q.includes(&ctx.role, kind) {
            continue;
        }
        let rows = match kind {
            "approval" => approvals(&mut ctx, &q, take, offset).await?,
            "signal" => signals(&mut ctx, &q, take, offset).await?,
            _ => records(&mut ctx, &q, kind, take, offset).await?,
        };
        items.extend(rows);
    }
    ctx.tx.commit().await?;
    if q.kind.is_none() {
        items.sort_by(compare)
    }
    let next = offset + q.limit;
    let more = q.kind.is_some() && items.len() > q.limit && next < 100;
    items.truncate(q.limit);
    let cursor = more.then(|| {
        app.cursors.seal(
            &scope,
            &json!({"ts":"offset","id":next.to_string()}).to_string(),
        )
    });
    Ok(Entity(json!({"items":items,"nextCursor":cursor})).into_response())
}
async fn signals(
    ctx: &mut TenantScope,
    q: &Query,
    take: usize,
    offset: usize,
) -> Result<Vec<Value>, Problem> {
    let f = Filters {
        q: q.q.clone(),
        project: None,
        company: None,
        repository: None,
        status: None,
        last: None,
        severity: None,
        cause: None,
        test_result: None,
        cursor: None,
        limit: take + offset - 1,
    };
    rows::signals(ctx, &f, None)
        .await?
        .iter()
        .skip(offset)
        .map(|row| serde_json::from_str(row.try_get("doc")?).map_err(|_| Problem::Internal))
        .collect()
}
async fn approvals(
    ctx: &mut TenantScope,
    q: &Query,
    take: usize,
    offset: usize,
) -> Result<Vec<Value>, Problem> {
    let mut after = None;
    let mut after_id = None;
    let mut items = vec![];
    let lower = q.q.to_lowercase();
    loop {
        let rows=sqlx::query("SELECT r.id::text,r.action,r.target::text,r.created_at,r.updated_at,c.id::text AS company,c.name FROM approval_requests r JOIN companies c ON c.tenant_id=r.tenant_id AND c.id=r.company_id
            WHERE r.tenant_id=$1::text::uuid AND ($2::text IS NULL OR r.id=$2::text::uuid) AND ($3::timestamptz IS NULL OR (r.created_at,r.id)<($3,$4::text::uuid))
            ORDER BY r.created_at DESC,r.id DESC LIMIT 500").bind(&ctx.tenant).bind(q.identifier.map(|_|lower.as_str())).bind(after).bind(after_id.as_deref()).fetch_all(&mut *ctx.tx).await?;
        for row in &rows {
            let target: Value =
                serde_json::from_str(row.try_get("target")?).map_err(|_| Problem::Internal)?;
            let title = crate::resources::approvals::title(row.try_get("action")?, &target);
            let normalized = title.to_lowercase();
            let tier = if q.identifier.is_some() || normalized == lower {
                "exact"
            } else if normalized.starts_with(&lower) {
                "prefix"
            } else if normalized.contains(&lower) {
                "contains"
            } else {
                continue;
            };
            let ts: DateTime<Utc> = row.try_get("updated_at")?;
            let record = json!({"id":row.try_get::<&str,_>("id")?,"title":title,"company_id":row.try_get::<&str,_>("company")?,"company_name":row.try_get::<&str,_>("name")?});
            items.push(output::base(
                "approval",
                &record,
                tier,
                q.identifier,
                ts.to_rfc3339_opts(SecondsFormat::Millis, true),
            ));
        }
        items.sort_by(compare);
        items.truncate(take + offset);
        if rows.len() < 500 {
            break;
        }
        let last = rows.last().ok_or(Problem::Internal)?;
        after = Some(last.try_get::<DateTime<Utc>, _>("created_at")?);
        after_id = Some(last.try_get::<String, _>("id")?);
    }
    Ok(items.into_iter().skip(offset).collect())
}
async fn records(
    ctx: &mut TenantScope,
    q: &Query,
    kind: &str,
    take: usize,
    offset: usize,
) -> Result<Vec<Value>, Problem> {
    macro_rules! page_sql {
        ($rows:literal,$rank:literal)=>{concat!(include_str!("palette/params.sql"),", b AS (",include_str!($rows),"), ranked AS (",include_str!($rank),") SELECT row_to_json(r)::text FROM ranked r ORDER BY tier,ts DESC,id DESC LIMIT $13 OFFSET $14")};
    }
    let sql = match kind {
        "company" => page_sql!("palette/company.sql", "palette/title_rank.sql"),
        "project" => page_sql!("palette/project.sql", "palette/title_rank.sql"),
        "objective" => page_sql!("palette/objective.sql", "palette/title_rank.sql"),
        "application" => page_sql!("palette/application.sql", "palette/title_rank.sql"),
        "interface" => page_sql!("palette/interface.sql", "palette/title_rank.sql"),
        "deployment" => page_sql!("palette/deployment.sql", "palette/title_rank.sql"),
        "build" => page_sql!("palette/build.sql", "palette/title_rank.sql"),
        "task" => page_sql!("palette/task.sql", "palette/task_rank.sql"),
        "run" => page_sql!("palette/run.sql", "palette/ordered.sql"),
        "requirement" => page_sql!("palette/requirement.sql", "palette/ordered.sql"),
        "pull_request" => page_sql!("palette/pull_request.sql", "palette/ordered.sql"),
        "issue" => page_sql!("palette/issue.sql", "palette/ordered.sql"),
        "capability_request" => page_sql!("palette/capability_request.sql", "palette/ordered.sql"),
        "knowledge" => page_sql!("palette/knowledge.sql", "palette/ordered.sql"),
        "plan_draft" => page_sql!("palette/plan_draft.sql", "palette/ordered.sql"),
        _ => return Err(Problem::Internal),
    };
    let pattern = escaped(&q.q);
    let lower = q.q.to_lowercase();
    let seq = if kind == "requirement" {
        lower
            .strip_prefix("req-")
            .filter(|s| {
                !s.starts_with('0') && s.len() <= 9 && s.bytes().all(|b| b.is_ascii_digit())
            })
            .and_then(|s| s.parse().ok())
    } else {
        q.reference.as_ref().map(|r| r.number)
    };
    let rows: Vec<String> = sqlx::query_scalar(sql)
        .bind(&ctx.tenant)
        .bind(&q.q)
        .bind(format!("{pattern}%"))
        .bind(format!("%{pattern}%"))
        .bind(q.identifier)
        .bind(&lower)
        .bind(&q.project)
        .bind(if kind == "run" {
            &q.run_state
        } else {
            &q.status
        })
        .bind(seq)
        .bind(q.reference.as_ref().and_then(|r| r.owner.as_deref()))
        .bind(q.reference.as_ref().and_then(|r| r.repo.as_deref()))
        .bind(matches!(ctx.role.as_str(), "owner" | "admin"))
        .bind(take as i64)
        .bind(offset as i64)
        .fetch_all(&mut *ctx.tx)
        .await?;
    rows.iter()
        .map(|raw| {
            output::item(
                kind,
                &serde_json::from_str(raw).map_err(|_| Problem::Internal)?,
                q,
            )
        })
        .collect()
}
