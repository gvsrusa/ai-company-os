mod filters;
mod palette;
mod rows;
mod run;

use super::*;
use crate::http::parsed_uuid;
use axum::{Router, routing::MethodRouter};
use filters::Filters;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Requirements,
    Questions,
    Signals,
    Files,
    Runs,
}
pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/tenants/{tenant_id}/search",
            axum::routing::get(palette::handle),
        )
        .route(
            "/v1/projects/{project_id}/requirement-search",
            read(Kind::Requirements),
        )
        .route(
            "/v1/tenants/{tenant_id}/review-question-search",
            read(Kind::Questions),
        )
        .route("/v1/tenants/{tenant_id}/signal-search", read(Kind::Signals))
        .route("/v1/tenants/{tenant_id}/file-search", read(Kind::Files))
        .route("/v1/tenants/{tenant_id}/run-search", read(Kind::Runs))
}
fn read(kind: Kind) -> MethodRouter<App> {
    axum::routing::get(
        move |State(app): State<App>,
              Extension(id): Extension<RequestId>,
              Path(key): Path<String>,
              RawQuery(raw): RawQuery,
              headers: HeaderMap| async move {
            page(
                &app,
                &headers,
                &key,
                raw.as_deref().unwrap_or_default(),
                kind,
            )
            .await
            .unwrap_or_else(|p| p.response(&id))
        },
    )
}
async fn visible(ctx: &mut TenantScope, project: &str) -> Result<(), Problem> {
    sqlx::query("SELECT 1 FROM projects WHERE id=$1::text::uuid")
        .bind(project)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    Ok(())
}
fn cursor_error(e: sqlx::Error) -> Problem {
    match e.as_database_error().and_then(|d| d.code()).as_deref() {
        Some("22007" | "22008") => Problem::Cursor,
        _ => e.into(),
    }
}
fn escaped(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

async fn page(
    app: &App,
    headers: &HeaderMap,
    key: &str,
    raw: &str,
    kind: Kind,
) -> Result<Response, Problem> {
    let access = if matches!(kind, Kind::Files | Kind::Runs) {
        "run.read"
    } else {
        "project.read"
    };
    let mut ctx = scope(
        app,
        headers,
        (kind != Kind::Requirements).then_some(key),
        access,
    )
    .await?;
    let mut project = None;
    if kind == Kind::Requirements {
        project = Some(uuid_param("projectId", key)?);
    }
    let f = Filters::parse(raw, kind)?;
    let scope = match kind {
        Kind::Requirements => format!(
            "requirement-search:{}",
            json!([ctx.tenant, project, f.status, f.q.to_lowercase()])
        ),
        Kind::Questions => format!(
            "review-question-search:{}",
            json!([
                ctx.tenant,
                ctx.user,
                f.q.to_lowercase(),
                f.project,
                f.status
            ])
        ),
        Kind::Signals => format!(
            "signal-search:{}",
            json!([
                ctx.tenant,
                ctx.user,
                f.q.to_lowercase(),
                f.company,
                f.status,
                f.severity
            ])
        ),
        Kind::Files => {
            let mut parts = vec![
                json!(ctx.tenant),
                json!(ctx.user),
                json!(f.q),
                json!(f.project),
                json!(f.repository),
            ];
            if let Some(last) = &f.last {
                parts.push(json!(last));
            }
            format!("file-search:{}", json!(parts))
        }
        Kind::Runs => {
            let mut parts = vec![
                json!(ctx.tenant),
                json!(ctx.user),
                json!(f.q.to_lowercase()),
                json!(f.status),
                json!(f.project),
            ];
            if let Some(cause) = &f.cause {
                parts.push(json!(cause));
            }
            if let Some(test) = &f.test_result {
                parts.push(json!(format!("test:{test}")));
            }
            format!("run-search:{}", json!(parts))
        }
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
    let rows = match kind {
        Kind::Requirements => {
            rows::requirements(
                &mut ctx,
                project.as_deref().ok_or(Problem::Internal)?,
                &f,
                token.as_ref(),
            )
            .await?
        }
        Kind::Questions => rows::questions(&mut ctx, &f, token.as_ref()).await?,
        Kind::Signals => rows::signals(&mut ctx, &f, token.as_ref()).await?,
        Kind::Files => rows::files(&mut ctx, &f, token.as_ref()).await?,
        Kind::Runs => rows::runs(&mut ctx, &f, token.as_ref()).await?,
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
        if kind == Kind::Runs {
            run::details(row, &mut dto["run"])?;
        }
        items.push(dto);
    }
    let next = if rows.len() > f.limit {
        let pos: Value = serde_json::from_str(rows[f.limit - 1].try_get("pos")?)
            .map_err(|_| Problem::Internal)?;
        Some(app.cursors.seal(&scope, &pos.to_string()))
    } else {
        None
    };
    ctx.tx.commit().await?;
    Ok(Entity(json!({"items":items,"nextCursor":next})).into_response())
}
