//! What knowledge_search returned, under the reader's current visibility for the entire lineage.
use super::*;
macro_rules! run_query {
    ($($suffix:literal),+) => {
        concat!("WITH RECURSIVE wanted AS (SELECT DISTINCT knowledge_item_id AS id FROM knowledge_receipts WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid),",
            include_str!("lineage.sql"),include_str!("events.sql"),$(include_str!($suffix)),+)
    };
}
const RUN: &str = run_query!("run_receipts.sql");
const CHANGES: &str = run_query!("corrections.sql", "changes.sql");
const ITEM: &str = concat!(
    "WITH RECURSIVE wanted AS (SELECT $2::text::uuid AS id),",
    include_str!("lineage.sql"),
    include_str!("item_receipts.sql")
);
const ACCEPTED: &str = concat!(
    "WITH RECURSIVE wanted AS (SELECT $2::text::uuid AS id),",
    include_str!("lineage.sql"),
    include_str!("corrections.sql"),
    include_str!("accepted.sql")
);
#[derive(Clone, Copy, PartialEq)]
enum List {
    Run,
    Item,
    Accepted,
}
pub(super) async fn accepted(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    read(
        &app,
        &headers,
        &key,
        raw.as_deref().unwrap_or(""),
        List::Accepted,
    )
    .await
    .unwrap_or_else(|p| p.response(&id))
}
pub(super) async fn for_run(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    read(
        &app,
        &headers,
        &key,
        raw.as_deref().unwrap_or(""),
        List::Run,
    )
    .await
    .unwrap_or_else(|p| p.response(&id))
}
pub(super) async fn for_item(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    read(
        &app,
        &headers,
        &key,
        raw.as_deref().unwrap_or(""),
        List::Item,
    )
    .await
    .unwrap_or_else(|p| p.response(&id))
}

fn digits(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max && s.bytes().all(|v| v.is_ascii_digit())
}
fn run_cursor(raw: Option<&str>) -> Result<(i32, i32), Problem> {
    let Some(raw) = raw else { return Ok((-1, 0)) };
    let (a, b) = raw
        .split_once('.')
        .filter(|(s, p)| digits(s, 9) && digits(p, 2))
        .ok_or(Problem::ListCursor)?;
    Ok((
        a.parse().map_err(|_| Problem::ListCursor)?,
        b.parse().map_err(|_| Problem::ListCursor)?,
    ))
}
fn item_cursor(raw: Option<&str>) -> Result<(Option<&str>, Option<&str>), Problem> {
    let Some(raw) = raw else {
        return Ok((None, None));
    };
    let (us, id) = raw
        .split_once('.')
        .filter(|(us, id)| {
            digits(us, 20) && uuid::Uuid::parse_str(id).is_ok_and(|v| v.to_string() == *id)
        })
        .ok_or(Problem::ListCursor)?;
    Ok((Some(us), Some(id)))
}
async fn read(
    app: &App,
    headers: &HeaderMap,
    key: &str,
    raw: &str,
    list: List,
) -> Result<Response, Problem> {
    let mut ctx = scope(
        app,
        headers,
        None,
        if list == List::Run {
            "run.read"
        } else {
            "knowledge.read"
        },
    )
    .await?;
    let key = uuid_param(
        if list == List::Run {
            "runId"
        } else {
            "knowledgeId"
        },
        key,
    )?;
    let fields = query::fields(raw);
    let mut errors = vec![];
    let cursor = fields.get("cursor").and_then(|v| {
        let s = v.as_str();
        if let Some(s) = s {
            if s.is_empty() {
                errors.push(issue(
                    "cursor",
                    "Too small: expected string to have >=1 characters",
                ))
            }
            if s.encode_utf16().count() > 200 {
                errors.push(issue(
                    "cursor",
                    "Too big: expected string to have <=200 characters",
                ))
            }
        } else {
            errors.push(issue(
                "cursor",
                "Invalid input: expected string, received array",
            ))
        }
        s
    });
    let accepted = list == List::Accepted;
    let (default, max) = if accepted { (20, 50) } else { (50, 100) };
    let limit = query::integer(&fields, "limit", default, 1, Some(max), &mut errors);
    if accepted {
        if fields.contains_key("review") {
            input::choice("review", fields.get("review"), &["undecided"], &mut errors);
        }
        if let Some(project) = fields.get("project") {
            match project.as_str() {
                None => errors.push(issue(
                    "project",
                    "Invalid input: expected string, received array",
                )),
                Some(s) if !valid_dto_uuid(s) => errors.push(issue("project", "Invalid UUID")),
                _ => {}
            }
        }
        input::check_keys(
            &fields,
            &["cursor", "limit", "review", "project"],
            &mut errors,
        );
    } else {
        input::check_keys(&fields, &["cursor", "limit"], &mut errors);
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let query = if list == List::Run {
        let (seq, pos) = run_cursor(cursor)?;
        sqlx::query_scalar(RUN)
            .bind(&ctx.tenant)
            .bind(&key)
            .bind(seq)
            .bind(pos)
    } else {
        let (us, id) = item_cursor(cursor)?;
        sqlx::query_scalar(if accepted { ACCEPTED } else { ITEM })
            .bind(&ctx.tenant)
            .bind(&key)
            .bind(us)
            .bind(id)
    };
    let query = query.bind(limit);
    let query = if accepted {
        query
            .bind(fields.get("project").and_then(Value::as_str))
            .bind(fields.contains_key("review"))
    } else {
        query
    };
    let row: String = query
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    ctx.tx.commit().await?;
    Ok(Entity(serde_json::from_str(&row).map_err(|_| Problem::Internal)?).into_response())
}

pub(super) async fn changes(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    view(&app, &id, &headers, &key, "runId", "run.read", CHANGES).await
}

pub(super) async fn origin(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    const ORIGIN: &str = concat!(
        "WITH RECURSIVE decision AS (SELECT * FROM knowledge_acceptance_reviews WHERE tenant_id=$1::text::uuid AND follow_up_task_id=$2::text::uuid LIMIT 1), wanted AS (SELECT knowledge_item_id AS id FROM decision),",
        include_str!("lineage.sql"),
        include_str!("corrections.sql"),
        include_str!("origin.sql")
    );
    view(&app, &id, &headers, &key, "taskId", "project.read", ORIGIN).await
}
async fn view(
    app: &App,
    id: &RequestId,
    headers: &HeaderMap,
    key: &str,
    param: &'static str,
    action: &str,
    sql: &'static str,
) -> Response {
    let result = async {
        let mut ctx = scope(app, headers, None, action).await?;
        let key = uuid_param(param, key)?;
        let doc: String = sqlx::query_scalar(sql)
            .bind(&ctx.tenant)
            .bind(key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        ctx.tx.commit().await?;
        Ok(Entity(serde_json::from_str(&doc).map_err(|_| Problem::Internal)?).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(id))
}
