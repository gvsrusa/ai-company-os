use super::*;
pub(super) async fn live(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "catalog.read").await?;
        let key = uuid_param("deploymentId", &key)?;
        let doc: String = sqlx::query_scalar(include_str!("live.sql"))
            .bind(key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        ctx.tx.commit().await?;
        Ok(Entity(serde_json::from_str(&doc).map_err(|_| Problem::Internal)?).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
pub(super) async fn overview(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "catalog.read").await?;
        let page = Page::parse(raw.as_deref().unwrap_or_default(), PageKind::Standard)?;
        let key = uuid_param("companyId", &key)?;
        let label = format!("release-overview:{}:{key}", ctx.tenant);
        let after: Option<Position> = page
            .cursor
            .as_ref()
            .map(|c| {
                app.cursors
                    .open(&label, c)
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .ok_or(Problem::Cursor)
            })
            .transpose()?;
        ensure_company(&mut ctx.tx, &key).await?;
        let rows = sqlx::query(include_str!("overview.sql"))
            .bind(&key)
            .bind(after.as_ref().map(|p| &p.ts))
            .bind(after.as_ref().map(|p| &p.id))
            .bind(page.limit as i64 + 1)
            .fetch_all(&mut *ctx.tx)
            .await?;
        let mut items = Vec::<Value>::new();
        for row in rows.iter().take(page.limit) {
            items.push(serde_json::from_str(row.try_get("doc")?).map_err(|_| Problem::Internal)?);
        }
        let next = if rows.len() > page.limit {
            let row = &rows[page.limit - 1];
            let pos = Position {
                ts: row.try_get("ts")?,
                id: row.try_get("id")?,
            };
            Some(app.cursors.seal(
                &label,
                &serde_json::to_string(&pos).map_err(|_| Problem::Internal)?,
            ))
        } else {
            None
        };
        ctx.tx.commit().await?;
        Ok(Entity(json!({"items":items,"nextCursor":next})).into_response())
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
