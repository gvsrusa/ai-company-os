use super::*;
use regex::Regex;
use std::sync::LazyLock;
const ACTIVE: &[&str] = &[
    "failed",
    "blocked",
    "in_review",
    "running",
    "ready",
    "proposed",
];
const FINISHED: &[&str] = &["accepted", "cancelled"];
const STATES: &[&str] = &[
    "proposed",
    "ready",
    "running",
    "blocked",
    "in_review",
    "accepted",
    "failed",
    "cancelled",
];
static TIME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$").unwrap()
});

struct Filters {
    view: String,
    state: Option<String>,
    coordinator: Option<String>,
    cursor: Option<String>,
    limit: i64,
}
impl Filters {
    fn parse(raw: &str) -> Result<Self, Problem> {
        let fields = query::fields(raw);
        let mut errors = Vec::new();
        let cursor = match fields.get("cursor") {
            Some(Value::String(s)) => {
                if s.is_empty() {
                    errors.push(issue(
                        "cursor",
                        "Too small: expected string to have >=1 characters",
                    ));
                }
                if s.chars().count() > 512 {
                    errors.push(issue(
                        "cursor",
                        "Too big: expected string to have <=512 characters",
                    ));
                }
                Some(s.clone())
            }
            Some(_) => {
                errors.push(issue(
                    "cursor",
                    "Invalid input: expected string, received array",
                ));
                None
            }
            None => None,
        };
        let limit = query::integer(&fields, "limit", 25, 1, Some(100), &mut errors);
        for (field, values) in [
            ("view", &["created", "active", "finished"][..]),
            ("state", STATES),
            ("coordinator", &["mine", "unclaimed"][..]),
        ] {
            if let Some(v) = fields.get(field)
                && !v.as_str().is_some_and(|s| values.contains(&s))
            {
                let options = values
                    .iter()
                    .map(|s| json!(s).to_string())
                    .collect::<Vec<_>>()
                    .join("|");
                errors.push(issue(
                    field,
                    &format!("Invalid option: expected one of {options}"),
                ));
            }
        }
        input::check_keys(
            &fields,
            &["cursor", "limit", "view", "state", "coordinator"],
            &mut errors,
        );
        let view = fields
            .get("view")
            .and_then(Value::as_str)
            .unwrap_or("created");
        let state = fields.get("state").and_then(Value::as_str);
        let coordinator = fields.get("coordinator").and_then(Value::as_str);
        if errors.is_empty() {
            if coordinator.is_some() && view != "active" {
                errors.push(issue(
                    "coordinator",
                    "coordinator filters the active view only",
                ));
            }
            if let Some(state) = state
                && !(view == "active" && ACTIVE.contains(&state)
                    || view == "finished" && FINISHED.contains(&state))
            {
                let m = if view == "created" {
                    "state filters the active or finished view only".into()
                } else {
                    format!("state must be one of the {view} view's states")
                };
                errors.push(issue("state", &m));
            }
        }
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        Ok(Self {
            view: view.into(),
            state: state.map(Into::into),
            coordinator: coordinator.map(Into::into),
            cursor,
            limit,
        })
    }
}

pub(super) async fn handler(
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
    let mut ctx = scope(app, headers, None, "project.read").await?;
    let q = Filters::parse(raw)?;
    let project = uuid_param("projectId", project)?;
    let created = q.view == "created";
    let active = q.view == "active";
    let mut scope_key = format!("tasks:{}:{project}", ctx.tenant);
    if !created {
        scope_key.push_str(&format!(
            ":{}:{}",
            q.view,
            q.state.as_deref().unwrap_or("*")
        ));
        match q.coordinator.as_deref() {
            Some("mine") => scope_key.push_str(&format!(":mine={}", ctx.user)),
            Some("unclaimed") => scope_key.push_str(":unclaimed"),
            _ => {}
        }
    }
    let mut timestamp = None;
    let mut last_id = None;
    let mut rank = 0;
    if let Some(cursor) = q.cursor {
        let raw = app
            .cursors
            .open(&scope_key, &cursor)
            .ok_or(Problem::Cursor)?;
        let pos: Value = serde_json::from_str(&raw).map_err(|_| Problem::Cursor)?;
        timestamp = Some(
            pos["ts"]
                .as_str()
                .filter(|s| TIME.is_match(s))
                .ok_or(Problem::Cursor)?
                .to_owned(),
        );
        last_id = Some(
            pos["id"]
                .as_str()
                .filter(|s| uuid::Uuid::try_parse(s).is_ok())
                .ok_or(Problem::Cursor)?
                .to_owned(),
        );
        if !created {
            rank = pos["r"]
                .as_i64()
                .filter(|r| {
                    (0..if active {
                        ACTIVE.len() as i64
                    } else {
                        FINISHED.len() as i64
                    })
                        .contains(r)
                })
                .ok_or(Problem::Cursor)?;
        }
    }
    sqlx::query("SELECT id FROM projects WHERE id=$1::text::uuid")
        .bind(&project)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let rows = if created {
        sqlx::query(concat!("SELECT ",include_str!("task.sql")," AS dto,created_at::text AS ts,id::text,0 AS rank,NULL::text AS coordinator FROM tasks t WHERE project_id=$1::text::uuid AND ($2::text IS NULL OR (created_at,id)>($2::text::timestamptz,$3::text::uuid)) ORDER BY created_at,id LIMIT $4"))
            .bind(&project).bind(timestamp).bind(last_id).bind(q.limit+1).fetch_all(&mut *ctx.tx).await?
    } else {
        let order = if active { ACTIVE } else { FINISHED };
        let states = q
            .state
            .as_deref()
            .map_or_else(|| order.to_vec(), |s| vec![s]);
        sqlx::query(concat!("WITH candidates AS (SELECT t.*,CASE WHEN $2 THEN array_position($3::text[],state)-1 ELSE 0 END AS rank,
            (SELECT coordinator_id FROM task_coordinator_assignments a WHERE a.tenant_id=t.tenant_id AND a.task_id=t.id ORDER BY revision DESC LIMIT 1) AS coordinator_id
            FROM tasks t WHERE project_id=$1::text::uuid AND state=ANY($4::text[])) SELECT ",include_str!("task.sql")," AS dto,updated_at::text AS ts,id::text,rank,coordinator_id::text AS coordinator
            FROM candidates t WHERE ($5::text IS NULL OR CASE WHEN $5='mine' THEN coordinator_id=$6::text::uuid ELSE coordinator_id IS NULL END)
            AND ($7::text IS NULL OR rank>$9 OR (rank=$9 AND (updated_at<$7::text::timestamptz OR (updated_at=$7::text::timestamptz AND id>$8::text::uuid)))) ORDER BY rank,updated_at DESC,t.id LIMIT $10"))
            .bind(&project).bind(active).bind(order).bind(states).bind(&q.coordinator).bind(&ctx.user).bind(timestamp).bind(last_id).bind(rank).bind(q.limit+1).fetch_all(&mut *ctx.tx).await?
    };
    let limit = q.limit as usize;
    let directory = if active
        && rows
            .iter()
            .any(|r| r.get::<Option<&str>, _>("coordinator").is_some())
    {
        task_coordinator::members(&mut ctx.tx).await?
    } else {
        Vec::new()
    };
    ctx.tx.commit().await?;
    let mut items = Vec::new();
    let mut next = None;
    for row in rows.iter().take(limit) {
        let mut dto: Value =
            serde_json::from_str(row.try_get("dto")?).map_err(|_| Problem::Internal)?;
        if active {
            dto["coordinator"] = row
                .try_get::<Option<&str>, _>("coordinator")?
                .map_or(Value::Null, |id| {
                    task_coordinator::person(&directory, &ctx.user, id)
                });
        }
        items.push(dto);
        if items.len() == limit && rows.len() > limit {
            let ts: &str = row.try_get("ts")?;
            let id: &str = row.try_get("id")?;
            let pos = if created {
                json!({"ts":ts,"id":id})
            } else {
                json!({"r":row.try_get::<i32,_>("rank")?,"ts":ts,"id":id})
            };
            next = Some(app.cursors.seal(&scope_key, &pos.to_string()));
        }
    }
    Ok(Entity(json!({"items":items,"nextCursor":next})).into_response())
}
