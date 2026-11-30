mod apply;
mod cancel;
mod confirm;
mod create;
mod dispatch_plan;
mod edit;
mod eligibility;
mod graph;
mod launch;
mod remap;
mod review;
use super::*;
use crate::tenants::{issue, type_name};
use axum::{
    Router,
    routing::{get, post},
};
use std::collections::HashSet;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/objectives/{objective_id}/plan-drafts",
            get(list).post(create::create),
        )
        .route(
            "/v1/objectives/{objective_id}/plan-draft-preview",
            get(eligibility::preview),
        )
        .route(
            "/v1/plan-drafts/{draft_id}",
            get(get_draft).patch(edit::update),
        )
        .route(
            "/v1/plan-drafts/{draft_id}/launch",
            get(launch::view).post(launch::launch),
        )
        .route(
            "/v1/plan-drafts/{draft_id}/launch-preview",
            get(launch::preview),
        )
        .route("/v1/plan-drafts/{draft_id}/retry", post(create::retry))
        .route("/v1/plan-drafts/{draft_id}/cancel", post(cancel::cancel))
        .route("/v1/plan-drafts/{draft_id}/apply", post(apply::apply))
        .route("/v1/plan-drafts/{draft_id}/review", get(review::get_review))
        .route(
            "/v1/plan-drafts/{draft_id}/review-handoffs",
            post(review::handoff),
        )
        .route(
            "/v1/plan-drafts/{draft_id}/review-answers",
            post(review::answer),
        )
        .route(
            "/v1/plan-drafts/{draft_id}/queue-dismissal",
            post(review::dismiss),
        )
        .route(
            "/v1/plan-drafts/{draft_id}/successor-remaps",
            post(remap::remap),
        )
        .route(
            "/v1/plan-drafts/{draft_id}/objective-confirmations",
            post(confirm::confirm),
        )
}

async fn base(
    tx: &mut Tx,
    objective: Option<&str>,
    draft: Option<&str>,
) -> Result<Vec<Value>, Problem> {
    let rows: Vec<(String, Option<i64>)> = sqlx::query_as(include_str!("plans/base.sql"))
        .bind(objective)
        .bind(draft)
        .fetch_all(&mut **tx)
        .await?;
    rows.into_iter()
        .map(|(s, count)| {
            let mut dto: Value = serde_json::from_str(&s).map_err(|_| Problem::Internal)?;
            if let Some(n) = count {
                dto["taskCount"] = json!(n);
            }
            Ok(dto)
        })
        .collect()
}

async fn full(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let mut body = base(tx, None, Some(key))
        .await?
        .pop()
        .ok_or(Problem::Missing)?;
    let detail: String = sqlx::query_scalar(include_str!("plans/detail.sql"))
        .bind(key)
        .fetch_one(&mut **tx)
        .await?;
    let fields: serde_json::Map<String, Value> =
        serde_json::from_str(&detail).map_err(|_| Problem::Internal)?;
    body.as_object_mut()
        .ok_or(Problem::Internal)?
        .extend(fields);
    Ok(body)
}

async fn get_draft(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let key = uuid_param("draftId", &key)?;
        let dto = full(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(write::versioned(dto))
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let key = uuid_param("objectiveId", &key)?;
        sqlx::query("SELECT 1 FROM objectives WHERE id=$1::text::uuid")
            .bind(&key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        let items = base(&mut ctx.tx, Some(&key), None).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

const STALE: &str = "The plan draft changed since you loaded it. Reload and retry.";

async fn locked(tx: &mut Tx, key: &str) -> Result<PgRow, Problem> {
    sqlx::query("SELECT id::text,company_id::text,project_id::text,project_name,agent_id::text,objective_id::text,objective_version,
        created_by::text,status,version,planning_run_id::text FROM plan_drafts WHERE id=$1::text::uuid FOR UPDATE")
        .bind(key).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)
}
fn check_version(d: &PgRow, expected: i64) -> Result<(), Problem> {
    let version = d.try_get::<i32, _>("version")?;
    if i64::from(version) == expected {
        Ok(())
    } else {
        Err(Problem::PreconditionFailed(STALE, Some(version)))
    }
}

fn task_key<'a>(path: &str, value: Option<&'a Value>, errors: &mut Vec<Value>) -> Option<&'a str> {
    let key = integration_input::string(path, value, errors)?;
    let valid = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    if key.is_empty()
        || key.len() > 40
        || !valid(key.as_bytes()[0])
        || !key.bytes().all(|b| valid(b) || b == b'-')
    {
        errors.push(crate::tenants::issue(
            path,
            "lowercase letters, digits and dashes (max 40)",
        ));
    }
    Some(key)
}
fn uuid<'a>(path: &str, value: Option<&'a Value>, errors: &mut Vec<Value>) -> Option<&'a str> {
    let raw = integration_input::string(path, value, errors)?;
    if !valid_dto_uuid(raw) {
        errors.push(crate::tenants::issue(path, "Invalid UUID"));
    }
    Some(raw)
}

fn list_field(name: &str, field: &str, value: &Value, errors: &mut Vec<Value>) -> Value {
    let Some(items) = value.as_array() else {
        errors.push(issue(
            field,
            &format!(
                "Invalid input: expected array, received {}",
                type_name(Some(value))
            ),
        ));
        return Value::Null;
    };
    let mut parsed = Vec::new();
    for (i, v) in items.iter().enumerate() {
        let p = format!("{field}.{i}");
        let item = match name {
            "acceptanceCriteria" => input::text(Some(v), &p, 1, 500, errors),
            "dependsOn" => task_key(&p, Some(v), errors),
            _ => uuid(&p, Some(v), errors),
        };
        if let Some(s) = item {
            parsed.push(s);
        }
    }
    let max = match name {
        "acceptanceCriteria" => 20,
        "dependsOn" => 30,
        _ => 50,
    };
    if items.len() > max {
        errors.push(issue(
            field,
            &format!("Too big: expected array to have <={max} items"),
        ));
    }
    if name == "requirementIds"
        && parsed.len() == items.len()
        && parsed.iter().collect::<HashSet<_>>().len() != items.len()
    {
        errors.push(issue(field, "each requirement may appear once"));
    }
    json!(parsed)
}
