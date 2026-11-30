use super::{App, Entity, Problem, RequestId, entity, input, scope, uuid_param};
use crate::resources::{Page, PageKind, Position};
use axum::{
    extract::{Extension, Path, RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::json;
use sqlx::Row;

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key, query.as_deref().unwrap_or_default())
        .await
        .map(IntoResponse::into_response)
        .unwrap_or_else(|e| e.response(&id))
}

async fn read(app: &App, headers: &HeaderMap, key: &str, query: &str) -> Result<Entity, Problem> {
    let mut ctx = scope(app, headers, None, "requirement.write").await?;
    let key = uuid_param("requirementId", key)?;
    let page = Page::parse(query, PageKind::RequirementCandidates)?;
    let subject = page.subject.ok_or(Problem::Internal)?;
    let list_scope = format!(
        "link-candidates:{}:{key}:{subject}:{}",
        ctx.tenant, page.query
    );
    let after: Option<Position> = page
        .cursor
        .as_ref()
        .map(|c| {
            app.cursors
                .open(&list_scope, c)
                .and_then(|v| serde_json::from_str(&v).ok())
                .ok_or(Problem::Cursor)
        })
        .transpose()?;
    let req=sqlx::query("SELECT company_id::text,project_id::text,status,key FROM requirements WHERE id=$1::text::uuid")
        .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    if req.try_get::<&str, _>("status")? == "superseded" {
        return Err(Problem::LifecycleConflict(format!(
            "{} is superseded; its trace is closed.",
            req.try_get::<&str, _>("key")?
        )));
    }
    let mut patterns = Vec::new();
    let mut prefixes = Vec::new();
    let mut numbers = Vec::new();
    for word in page
        .query
        .split(input::js_whitespace)
        .filter(|s| !s.is_empty())
        .take(8)
    {
        let escaped = word
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        patterns.push(format!("%{escaped}%"));
        prefixes.push(format!("{}%", escaped.to_lowercase()));
        let digits = word.strip_prefix('#').unwrap_or(word);
        numbers.push(
            if (1..=9).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit()) {
                digits.parse::<i32>().ok()
            } else {
                None
            },
        );
    }
    let rows = sqlx::query(include_str!("candidates.sql"))
        .bind(key)
        .bind(req.try_get::<&str, _>("project_id")?)
        .bind(req.try_get::<&str, _>("company_id")?)
        .bind(subject)
        .bind(patterns)
        .bind(prefixes)
        .bind(numbers)
        .bind(after.as_ref().map(|p| &p.ts))
        .bind(after.as_ref().map(|p| &p.id))
        .bind((page.limit + 1) as i64)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let items = rows
        .iter()
        .take(page.limit)
        .map(|r| entity(r.try_get("item")?))
        .collect::<Result<Vec<_>, Problem>>()?;
    let next = if rows.len() > page.limit {
        let last = &rows[page.limit - 1];
        let pos = Position {
            ts: last.try_get("cursor_ts")?,
            id: last.try_get("id")?,
        };
        Some(app.cursors.seal(
            &list_scope,
            &serde_json::to_string(&pos).map_err(|_| Problem::Internal)?,
        ))
    } else {
        None
    };
    ctx.tx.commit().await?;
    Ok(Entity(json!({"items":items,"nextCursor":next})))
}
