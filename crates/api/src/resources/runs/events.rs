use super::super::{TenantScope, input, js_number};
use crate::{http::Problem, tenants::issue};
use serde_json::{Map, Value, json};
use sqlx::{Row, postgres::PgRow};

pub(super) const PAGE_SIZE: i64 = 500;

pub(super) fn fields(raw: &str) -> Map<String, Value> {
    let mut fields = Map::new();
    for (name, value) in url::form_urlencoded::parse(raw.as_bytes()) {
        if fields.contains_key(name.as_ref()) {
            fields.insert(name.into_owned(), Value::Null);
        } else {
            fields.insert(name.into_owned(), json!(value));
        }
    }
    fields
}

pub(super) fn integer(
    fields: &Map<String, Value>,
    field: &str,
    default: i64,
    min: i64,
    max: Option<i64>,
    errors: &mut Vec<Value>,
) -> i64 {
    let Some(raw) = fields.get(field) else {
        return default;
    };
    let n = match raw.as_str().map(str::trim) {
        Some("") => 0.0,
        Some(s) => js_number(s),
        None => f64::NAN,
    };
    if n.is_nan() {
        errors.push(issue(field, "Invalid input: expected number, received NaN"));
    } else if !n.is_finite() {
        errors.push(issue(
            field,
            "Invalid input: expected number, received number",
        ));
    } else if n.fract() != 0.0 {
        errors.push(issue(field, "Invalid input: expected int, received number"));
    } else {
        if n.abs() > 9_007_199_254_740_991.0 {
            errors.push(issue(
                field,
                if n < 0.0 {
                    "Too small: expected int to be >=-9007199254740991"
                } else {
                    "Too big: expected int to be <=9007199254740991"
                },
            ));
        }
        if n < min as f64 {
            errors.push(issue(
                field,
                &format!("Too small: expected number to be >={min}"),
            ));
        }
        if let Some(max) = max
            && n > max as f64
        {
            errors.push(issue(
                field,
                &format!("Too big: expected number to be <={max}"),
            ));
        }
    }
    n as i64
}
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
