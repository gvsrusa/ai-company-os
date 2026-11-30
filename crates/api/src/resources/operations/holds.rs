use super::*;
use std::{collections::BTreeSet, sync::LazyLock};

struct Filters {
    month: Option<String>,
    state: Option<String>,
    cursor: Option<String>,
    limit: usize,
}

impl Filters {
    fn parse(raw: &str) -> Result<Self, Problem> {
        let fields = query::fields(raw);
        let mut errors = Vec::new();
        let month = fields.get("month").and_then(Value::as_str);
        if fields.contains_key("month") && month.is_none() {
            errors.push(issue(
                "month",
                "Invalid input: expected string, received array",
            ));
        } else if usage::Period::new(month).is_err() {
            errors.push(issue("month", "Use a month as YYYY-MM."));
        }
        let state = fields.get("state").and_then(Value::as_str);
        if fields.contains_key("state") && !matches!(state, Some("held" | "ambiguous")) {
            errors.push(issue(
                "state",
                r#"Invalid option: expected one of "held"|"ambiguous""#,
            ));
        }
        let cursor = fields.get("cursor").and_then(Value::as_str);
        if fields.contains_key("cursor") {
            let error = match cursor {
                None => Some("Invalid input: expected string, received array"),
                Some("") => Some("Too small: expected string to have >=1 characters"),
                Some(s) if s.chars().count() > 512 => {
                    Some("Too big: expected string to have <=512 characters")
                }
                _ => None,
            };
            if let Some(message) = error {
                errors.push(issue("cursor", message));
            }
        }
        let limit = query::integer(&fields, "limit", 50, 1, Some(100), &mut errors);
        input::check_keys(&fields, &["month", "state", "cursor", "limit"], &mut errors);
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        Ok(Self {
            month: month.map(str::to_owned),
            state: state.map(str::to_owned),
            cursor: cursor.map(str::to_owned),
            limit: limit as usize,
        })
    }
}

fn receipt(item: &Value) -> &'static str {
    static ROUTE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"^openai-compatible:[a-z0-9][a-z0-9-]{1,39}:[^\r\n\x{2028}\x{2029}]+$")
            .unwrap()
    });
    if item["state"] == "held" {
        return "call_in_progress";
    }
    if !item["route"]
        .as_str()
        .is_some_and(|route| ROUTE.is_match(route))
    {
        return "unsupported_route";
    }
    if item["providerResponseId"]
        .as_str()
        .is_none_or(str::is_empty)
    {
        return "no_provider_response";
    }
    "available"
}

pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    page(&app, &headers, &project, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn page(
    app: &App,
    headers: &HeaderMap,
    project: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "run.read").await?;
    let project = uuid_param("projectId", project)?;
    let filters = Filters::parse(raw)?;
    let list = format!(
        "spend-holds:{}:{}:{}:{}",
        ctx.tenant,
        project,
        filters.month.as_deref().unwrap_or("*"),
        filters.state.as_deref().unwrap_or("*")
    );
    let after = position(app, &list, filters.cursor.as_deref())?;
    let current: String = sqlx::query_scalar(
        "SELECT to_char(now() AT TIME ZONE 'UTC','YYYY-MM') FROM projects WHERE id=$1::text::uuid",
    )
    .bind(&project)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let rows = sqlx::query(concat!(
        include_str!("hold_source.sql"),
        include_str!("holds.sql")
    ))
    .bind(&project)
    .bind(filters.month.map(|m| format!("{m}-01")))
    .bind(filters.state)
    .bind(after.as_ref().map(|p| &p.ts))
    .bind(after.as_ref().map(|p| &p.id))
    .bind((filters.limit + 1) as i64)
    .fetch_all(&mut *ctx.tx)
    .await?;
    let mut months = BTreeSet::from([current.as_str()]);
    let mut items = Vec::new();
    for row in rows.iter().take(filters.limit) {
        months.insert(row.try_get("month")?);
        let mut item = parse(row.try_get("item")?)?;
        if !item["source"].is_null() {
            item["receipt"] = json!(receipt(&item));
            items.push(item);
        }
    }
    let amounts: Vec<String> = sqlx::query_scalar("SELECT json_build_object('month', m, 'settledMicros', coalesce(s.settled_micros,0),
        'heldMicros',coalesce(s.held_micros,0), 'current', m=$3)::text FROM unnest($1::text[]) AS m
        LEFT JOIN project_spend_months s ON s.project_id=$2::text::uuid AND s.month=(m||'-01')::date ORDER BY m")
        .bind(months.into_iter().collect::<Vec<_>>()).bind(&project).bind(&current).fetch_all(&mut *ctx.tx).await?;
    let balances = amounts
        .iter()
        .map(|v| parse(v))
        .collect::<Result<Vec<_>, _>>()?;
    let next = next_cursor(app, &list, &rows, filters.limit)?;
    ctx.tx.commit().await?;
    Ok(
        Entity(json!({"items":items,"nextCursor":next,"currentMonth":current,"balances":balances}))
            .into_response(),
    )
}
