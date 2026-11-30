use super::*;
use crate::tenants::issue;
use axum::{Router, routing::get};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/projects/{project_id}/requirement-search",
            get(requirements),
        )
        .route(
            "/v1/tenants/{tenant_id}/review-question-search",
            get(questions),
        )
}
struct Filters {
    q: String,
    project: Option<String>,
    status: Option<String>,
    cursor: Option<String>,
    limit: usize,
}
#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Requirements,
    Questions,
}
impl Filters {
    fn parse(raw: &str, kind: Kind) -> Result<Self, Problem> {
        let fields = query::fields(raw);
        let mut errors = Vec::new();
        let questions = kind == Kind::Questions;
        let text = |key: &str| fields.get(key).and_then(Value::as_str);
        let q = text("q").unwrap_or("").trim_matches(input::js_whitespace);
        if fields.contains_key("q") && text("q").is_none() {
            errors.push(issue("q", "Invalid input: expected string, received array"));
        } else if questions && !fields.contains_key("q") {
            errors.push(issue(
                "q",
                "Invalid input: expected string, received undefined",
            ));
        } else if questions && q.chars().count() < 2 {
            errors.push(issue(
                "q",
                "Too small: expected string to have >=2 characters",
            ));
        } else if q.chars().count() > 200 {
            errors.push(issue(
                "q",
                "Too big: expected string to have <=200 characters",
            ));
        }
        let project = text("projectId");
        if questions && fields.contains_key("projectId") {
            match project {
                None => errors.push(issue(
                    "projectId",
                    "Invalid input: expected string, received array",
                )),
                Some(s) if !valid_dto_uuid(s) => errors.push(issue("projectId", "Invalid UUID")),
                _ => {}
            }
        }
        let choices: &[&str] = if questions {
            &["open", "answered", "withdrawn", "ended"]
        } else {
            &["draft", "agreed", "superseded"]
        };
        let status = text("status");
        if fields.contains_key("status") && !status.is_some_and(|v| choices.contains(&v)) {
            let options = choices
                .iter()
                .map(|s| json!(s).to_string())
                .collect::<Vec<_>>()
                .join("|");
            errors.push(issue(
                "status",
                &format!("Invalid option: expected one of {options}"),
            ));
        }
        let cursor = text("cursor");
        if fields.contains_key("cursor") {
            match cursor {
                None => errors.push(issue(
                    "cursor",
                    "Invalid input: expected string, received array",
                )),
                Some("") => errors.push(issue(
                    "cursor",
                    "Too small: expected string to have >=1 characters",
                )),
                Some(s) if s.chars().count() > 512 => errors.push(issue(
                    "cursor",
                    "Too big: expected string to have <=512 characters",
                )),
                _ => {}
            }
        }
        let limit = query::integer(
            &fields,
            "limit",
            20,
            1,
            Some(if questions { 25 } else { 50 }),
            &mut errors,
        );
        let keys: &[&str] = if questions {
            &["q", "projectId", "status", "cursor", "limit"]
        } else {
            &["q", "status", "cursor", "limit"]
        };
        input::check_keys(&fields, keys, &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        Ok(Self {
            q: q.into(),
            project: project.map(Into::into),
            status: status.map(Into::into),
            cursor: cursor.map(Into::into),
            limit: limit as usize,
        })
    }
    fn escaped(&self) -> String {
        self.q
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_")
    }
}
async fn visible(ctx: &mut TenantScope, project: &str) -> Result<(), Problem> {
    sqlx::query("SELECT 1 FROM projects WHERE id=$1::text::uuid")
        .bind(project)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    Ok(())
}
async fn questions(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tenant): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    page(
        &app,
        &headers,
        &tenant,
        raw.as_deref().unwrap_or_default(),
        Kind::Questions,
    )
    .await
    .unwrap_or_else(|p| p.response(&id))
}
async fn requirements(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    page(
        &app,
        &headers,
        &project,
        raw.as_deref().unwrap_or_default(),
        Kind::Requirements,
    )
    .await
    .unwrap_or_else(|p| p.response(&id))
}
async fn page(
    app: &App,
    headers: &HeaderMap,
    key: &str,
    raw: &str,
    kind: Kind,
) -> Result<Response, Problem> {
    let mut ctx = scope(
        app,
        headers,
        (kind == Kind::Questions).then_some(key),
        "project.read",
    )
    .await?;
    let project = if kind == Kind::Requirements {
        Some(uuid_param("projectId", key)?)
    } else {
        None
    };
    let f = Filters::parse(raw, kind)?;
    let scope = match &project {
        Some(p) => format!(
            "requirement-search:{}",
            json!([ctx.tenant, p, f.status, f.q.to_lowercase()])
        ),
        None => format!(
            "review-question-search:{}",
            json!([
                ctx.tenant,
                ctx.user,
                f.q.to_lowercase(),
                f.project,
                f.status
            ])
        ),
    };
    let token: Option<Value> = f
        .cursor
        .as_ref()
        .map(|c| {
            app.cursors
                .open(&scope, c)
                .and_then(|v| serde_json::from_str(&v).ok())
                .ok_or(Problem::Cursor)
        })
        .transpose()?;
    sqlx::query("SET LOCAL statement_timeout='2s'")
        .execute(&mut *ctx.tx)
        .await?;
    let rows = match &project {
        Some(p) => {
            let after = token
                .as_ref()
                .map(|v| {
                    let tier = v["tier"]
                        .as_i64()
                        .filter(|n| (0..=3).contains(n))
                        .ok_or(Problem::Cursor)?;
                    let seq = v["seq"]
                        .as_i64()
                        .filter(|n| *n >= 1)
                        .ok_or(Problem::Cursor)?;
                    if v["v"] != 1 {
                        return Err(Problem::Cursor);
                    }
                    Ok((tier as i32, seq))
                })
                .transpose()?;
            visible(&mut ctx, p).await?;
            let lower = f.q.to_ascii_lowercase();
            let n = lower.strip_prefix("req-").unwrap_or(&lower);
            let seq = if (1..=9).contains(&n.len())
                && !n.starts_with('0')
                && n.bytes().all(|b| b.is_ascii_digit())
            {
                n.parse::<i32>().ok()
            } else {
                None
            };
            let escaped = f.escaped();
            sqlx::query(include_str!("search/requirements.sql"))
                .bind(p)
                .bind(&f.q)
                .bind(&f.status)
                .bind(seq)
                .bind(format!("{escaped}%"))
                .bind(format!("%{escaped}%"))
                .bind(after.map(|v| v.0))
                .bind(after.map(|v| v.1))
                .bind(f.limit as i64 + 1)
                .fetch_all(&mut *ctx.tx)
                .await?
        }
        None => {
            let after: Option<Position> = token
                .map(|v| serde_json::from_value(v).map_err(|_| Problem::Cursor))
                .transpose()?;
            if after
                .as_ref()
                .is_some_and(|p| crate::http::parsed_uuid(&p.id).is_none())
            {
                return Err(Problem::Cursor);
            }
            if let Some(p) = &f.project {
                visible(&mut ctx, p).await?;
            }
            sqlx::query(include_str!("search/questions.sql"))
                .bind(&ctx.tenant)
                .bind(format!("%{}%", f.escaped()))
                .bind(&f.project)
                .bind(&f.status)
                .bind(after.as_ref().map(|p| &p.ts))
                .bind(after.as_ref().map(|p| &p.id))
                .bind(f.limit as i64 + 1)
                .fetch_all(&mut *ctx.tx)
                .await
                .map_err(|e| {
                    if e.as_database_error()
                        .and_then(|d| d.code())
                        .is_some_and(|c| c.starts_with("2200") || c == "22007" || c == "22008")
                    {
                        Problem::Cursor
                    } else {
                        e.into()
                    }
                })?
        }
    };
    let mut items = Vec::new();
    for row in rows.iter().take(f.limit) {
        let mut dto: Value =
            serde_json::from_str(row.try_get("doc")?).map_err(|_| Problem::Internal)?;
        if kind == Kind::Questions {
            dto["excerpt"] = json!(aicos_api_core::search::excerpt(
                row.try_get("matched_text")?,
                &f.q,
                160
            ));
        }
        items.push(dto);
    }
    let next = if rows.len() > f.limit {
        let last = &rows[f.limit - 1];
        let pos = if kind == Kind::Questions {
            json!({"ts":last.try_get::<&str,_>("cursor_ts")?,"id":last.try_get::<&str,_>("id")?})
        } else {
            json!({"v":1,"tier":last.try_get::<i32,_>("tier")?,"seq":last.try_get::<i32,_>("seq")?})
        };
        Some(app.cursors.seal(&scope, &pos.to_string()))
    } else {
        None
    };
    ctx.tx.commit().await?;
    Ok(Entity(json!({"items":items,"nextCursor":next})).into_response())
}
