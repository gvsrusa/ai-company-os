use super::*;

pub(super) async fn find(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    search(&app, &headers, &key, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn search(app: &App, headers: &HeaderMap, key: &str, raw: &str) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "knowledge.read").await?;
    let company = uuid_param("companyId", key)?;
    let filters = query::fields(raw);
    let mut errors = vec![];
    let q = filters.get("q").and_then(|v| {
        if v.is_null() {
            errors.push(issue("q", "Invalid input: expected string, received array"));
            None
        } else {
            input::text(Some(v), "q", 2, 200, &mut errors)
        }
    });
    if filters.contains_key("scopeType") {
        fields::choice(
            "scopeType",
            filters.get("scopeType"),
            fields::SCOPES,
            &mut errors,
        );
    }
    if let Some(v) = filters.get("scopeId") {
        match v.as_str() {
            None => errors.push(issue(
                "scopeId",
                "Invalid input: expected string, received array",
            )),
            Some(s) if !valid_dto_uuid(s) => errors.push(issue("scopeId", "Invalid UUID")),
            _ => {}
        }
    }
    if filters.contains_key("kind") {
        fields::choice("kind", filters.get("kind"), fields::KINDS, &mut errors);
    }
    if filters.contains_key("status") {
        fields::choice(
            "status",
            filters.get("status"),
            &["current", "stale", "invalidated", "superseded"],
            &mut errors,
        );
    }
    let limit = query::integer(&filters, "limit", 25, 1, Some(100), &mut errors);
    input::check_keys(
        &filters,
        &["q", "scopeType", "scopeId", "kind", "status", "limit"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    ensure_company(&mut ctx.tx, &company).await?;
    let attr = |k: &str| filters.get(k).and_then(Value::as_str);
    let mut rows: Vec<String> = sqlx::query_scalar(include_str!("search.sql"))
        .bind(&company)
        .bind(restricted(&ctx))
        .bind(Utc::now().timestamp_millis())
        .bind(q)
        .bind(attr("scopeType"))
        .bind(attr("scopeId"))
        .bind(attr("kind"))
        .bind(attr("status"))
        .bind(limit + 1)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let truncated = rows.len() > limit as usize;
    rows.truncate(limit as usize);
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        let mut dto: Value = serde_json::from_str(&row).map_err(|_| Problem::Internal)?;
        let body = dto["excerpt"].as_str().ok_or(Problem::Internal)?;
        let mut units = 0;
        if let Some((end, _)) = body.char_indices().find(|(_, c)| {
            units += c.len_utf16();
            units > 300
        }) {
            dto["excerpt"] = json!(format!("{}…", &body[..end]));
        }
        items.push(dto);
    }
    ctx.tx.commit().await?;
    Ok(Entity(json!({"truncated":truncated,"items":items})).into_response())
}
