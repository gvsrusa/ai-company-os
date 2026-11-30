pub(super) use super::super::query::{fields, integer};
use super::super::{TenantScope, input};
use crate::http::Problem;
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};

pub(in crate::resources) const PAGE_SIZE: i64 = 500;

pub(super) fn page_query(raw: &str) -> Result<(i64, i64), Problem> {
    let fields = fields(raw);
    let mut errors = Vec::new();
    let after = integer(&fields, "after", -1, -1, None, &mut errors);
    let limit = integer(&fields, "limit", PAGE_SIZE, 1, Some(PAGE_SIZE), &mut errors);
    input::check_keys(&fields, &["after", "limit"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok((after, limit))
}

pub(super) fn event(row: &PgRow) -> Result<Value, Problem> {
    let payload: Value =
        serde_json::from_str(row.try_get("payload")?).map_err(|_| Problem::Internal)?;
    Ok(
        json!({"seq":row.try_get::<i32,_>("seq")?,"type":row.try_get::<&str,_>("type")?,
        "payload":if payload.is_null(){json!({})}else{payload},"createdAt":row.try_get::<&str,_>("created")?}),
    )
}

pub(super) async fn page(
    ctx: &mut TenantScope,
    run: &str,
    after: i64,
    limit: i64,
) -> Result<Value, Problem> {
    let rows=sqlx::query(r#"SELECT seq,type,payload::text,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created
        FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid AND seq>$3::bigint ORDER BY seq LIMIT $4"#)
        .bind(&ctx.tenant).bind(run).bind(after).bind(limit+1).fetch_all(&mut *ctx.tx).await?;
    let position: i64 = if after < 0 {
        0
    } else {
        sqlx::query_scalar("SELECT count(*) FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid AND seq<=$3::bigint")
            .bind(&ctx.tenant).bind(run).bind(after).fetch_one(&mut *ctx.tx).await?
    };
    let previous = if position == 0 {
        None
    } else if position <= limit {
        Some(-1)
    } else {
        sqlx::query_scalar("SELECT seq FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid ORDER BY seq OFFSET $3 LIMIT 1")
            .bind(&ctx.tenant).bind(run).bind(position-limit-1).fetch_optional(&mut *ctx.tx).await?
    };
    let events = rows
        .iter()
        .take(limit as usize)
        .map(event)
        .collect::<Result<Vec<_>, _>>()?;
    let next = events
        .last()
        .and_then(|e| e["seq"].as_i64())
        .unwrap_or(after);
    Ok(
        json!({"items":events,"position":position,"next":next,"hasMore":rows.len()>limit as usize,"previous":previous}),
    )
}
