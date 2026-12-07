mod fields;
mod items;
mod reviews;
use super::*;
use crate::tenants::issue;
use axum::{
    Router,
    routing::{get, post},
};
use fields::Window;

// Existing signed review tokens encode source types by this index.
const SOURCES: [&str; 16] = [
    "task_transition",
    "run_event",
    "pull_request",
    "evidence_record",
    "pull_request_state_change",
    "pull_request_webhook_event",
    "design_review",
    "capability_decision",
    "requirement_decision",
    "requirement_carry_forward",
    "task_follow_up",
    "plan_review_question",
    "plan_review_answer",
    "task_review_question",
    "task_review_answer",
    "task_review_return",
];
pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/companies/{company_id}/changes", get(list))
        .route(
            "/v1/companies/{company_id}/changes/reviews",
            post(reviews::mark),
        )
}
fn uuid(s: &str) -> bool {
    s.len() == 36 && uuid::Uuid::parse_str(s).is_ok()
}
fn open(app: &App, scope: &str, token: &str) -> Option<Value> {
    serde_json::from_str(&app.cursors.open(scope, token)?).ok()
}
#[derive(Deserialize)]
struct Position {
    until: String,
    ts: String,
    #[serde(rename = "type")]
    source: String,
    id: String,
}
fn pg_time(s: &str) -> bool {
    chrono::DateTime::parse_from_rfc3339(s).is_ok()
        || chrono::DateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S%.f%#z").is_ok()
}
async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    feed(&app, &headers, &company, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn feed(
    app: &App,
    headers: &HeaderMap,
    company: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let company = uuid_param("companyId", company)?;
    let obj = fields::query_fields(raw);
    let mut errors = Vec::new();
    let w = Window::parse(&obj, false, &mut errors);
    let cursor = obj
        .contains_key("cursor")
        .then(|| fields::string(&obj, "cursor", 512, &mut errors))
        .flatten();
    let limit = query::integer(&obj, "limit", 50, 1, Some(100), &mut errors);
    let view = match obj.get("view") {
        None => "all",
        Some(v) if matches!(v.as_str(), Some("all" | "unreviewed")) => v.as_str().unwrap_or("all"),
        _ => {
            errors.push(issue(
                "view",
                r#"Invalid option: expected one of "all"|"unreviewed""#,
            ));
            "all"
        }
    };
    input::check_keys(
        &obj,
        &["since", "until", "project", "cursor", "limit", "view"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let list_scope = w.list_scope(&ctx, &company, view);
    let after = cursor
        .map(|token| {
            open(app, &list_scope, &token)
                .and_then(|v| serde_json::from_value::<Position>(v).ok())
                .filter(|p| {
                    SOURCES.contains(&p.source.as_str())
                        && uuid(&p.id)
                        && pg_time(&p.until)
                        && pg_time(&p.ts)
                })
                .ok_or(Problem::Cursor)
        })
        .transpose()?;
    ensure_company(&mut ctx.tx, &company).await?;
    let span=sqlx::query(r#"SELECT u::text AS bound,to_char(u AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS iso,$1::text::timestamptz<u AS ok,
        $1::text::timestamptz<u-interval '90 days' AS early,coalesce($2::text::timestamptz>now(),false) AS future
        FROM (SELECT coalesce($3::text::timestamptz,$2::text::timestamptz,date_trunc('milliseconds',now())) AS u) b"#)
        .bind(&w.since).bind(&w.until).bind(after.as_ref().map(|p|&p.until)).fetch_one(&mut *ctx.tx).await?;
    for (invalid, detail, path, message) in [
        (
            span.try_get("future")?,
            "The period cannot end in the future.",
            "until",
            "Choose an end that has already passed.",
        ),
        (
            !span.try_get::<bool, _>("ok")?,
            "The window must start before it ends.",
            "since",
            "Choose a start in the past.",
        ),
        (
            span.try_get("early")?,
            "A window may span at most 90 days.",
            "since",
            "Choose a start within 90 days.",
        ),
    ] {
        if invalid {
            return Err(Problem::ValidationDetail(
                detail.into(),
                json!([issue(path, message)]),
            ));
        }
    }
    let all: Vec<(String, String)> =
        sqlx::query_as("SELECT id::text,name FROM projects WHERE company_id=$1::text::uuid")
            .bind(&company)
            .fetch_all(&mut *ctx.tx)
            .await?;
    let projects: HashMap<_, _> = all.into_iter().collect();
    let selected = w
        .projects
        .clone()
        .unwrap_or_else(|| projects.keys().cloned().collect());
    if selected.iter().any(|p| !projects.contains_key(p)) {
        return Err(Problem::Missing);
    }
    let bound = span.try_get::<&str, _>("bound")?;
    let raw: Vec<String> = sqlx::query_scalar(include_str!("changes/feed.sql"))
        .bind(&company)
        .bind(&selected)
        .bind(&w.since)
        .bind(bound)
        .bind(&ctx.tenant)
        .bind(&ctx.user)
        .bind(after.as_ref().map(|p| &p.ts))
        .bind(after.as_ref().map(|p| &p.source))
        .bind(after.as_ref().map(|p| &p.id))
        .bind(view == "unreviewed")
        .bind(limit + 1)
        .bind(runs::PAGE_SIZE as i32)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let more = raw.len() > limit as usize;
    let page = raw
        .iter()
        .take(limit as usize)
        .map(|s| serde_json::from_str::<Value>(s).map_err(|_| Problem::Internal))
        .collect::<Result<Vec<_>, _>>()?;
    let next = page.last().filter(|_| more).map(|r| {
        app.cursors.seal(
            &list_scope,
            &json!({"until":bound,"ts":r["cursor_ts"],"type":r["source_type"],"id":r["id"]})
                .to_string(),
        )
    });
    let token = if page.is_empty() {
        None
    } else {
        let mut entries = Vec::new();
        let mut included = Vec::new();
        for row in &page {
            let index = SOURCES
                .iter()
                .position(|s| row["source_type"] == *s)
                .ok_or(Problem::Internal)?;
            entries.push(json!([index, row["id"]]));
            for id in [&row["project_id"], &row["counterpart_project_id"]]
                .into_iter()
                .filter_map(Value::as_str)
            {
                if !included.contains(&id) {
                    included.push(id);
                }
            }
        }
        Some(
            app.cursors.seal(
                &w.review_scope(&ctx, &company)?,
                &json!({"e":entries,"p":included,"at":chrono::Utc::now().timestamp_millis()})
                    .to_string(),
            ),
        )
    };
    let dto = json!({"window":{"since":w.since,"until":span.try_get::<&str,_>("iso")?},"items":page.iter().map(|r|items::item(r,&projects)).collect::<Vec<_>>(),
        "nextCursor":next,"reviewToken":token});
    ctx.tx.commit().await?;
    Ok(Entity(dto).into_response())
}
