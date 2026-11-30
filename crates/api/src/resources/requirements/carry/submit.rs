use super::{App, Entity, Problem, RequestId, scope, uuid_param};
use crate::{
    idempotency::PostKey,
    resources::{TenantScope, input, integration_input::uuid, tasks::task_content, write},
    tenants::{issue, type_name},
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::HashSet;

#[derive(Clone, Copy)]
enum Operation {
    Forward,
    FollowUp,
}

impl Operation {
    fn parse(self, req: &Request) -> Result<Value, Problem> {
        let obj = input::object(req)?;
        let mut errors = vec![];
        let data = match self {
            Self::FollowUp => {
                let source = uuid(
                    "predecessorTaskId",
                    obj.get("predecessorTaskId"),
                    &mut errors,
                );
                let mut data = task_content(obj, true, &mut errors);
                data["predecessorTaskId"] = json!(source);
                input::check_keys(
                    obj,
                    &[
                        "predecessorTaskId",
                        "title",
                        "description",
                        "acceptanceCriteria",
                    ],
                    &mut errors,
                );
                data
            }
            Self::Forward => {
                let value = obj.get("taskIds");
                if let Some(ids) = value.and_then(Value::as_array) {
                    let mut seen = HashSet::new();
                    let mut all_strings = true;
                    for (i, id) in ids.iter().enumerate() {
                        if let Some(raw) = uuid(&format!("taskIds.{i}"), Some(id), &mut errors) {
                            seen.insert(raw.to_ascii_lowercase());
                        } else {
                            all_strings = false;
                        }
                    }
                    if ids.is_empty() {
                        errors.push(issue(
                            "taskIds",
                            "Too small: expected array to have >=1 items",
                        ));
                    }
                    if ids.len() > 100 {
                        errors.push(issue(
                            "taskIds",
                            "Too big: expected array to have <=100 items",
                        ));
                    }
                    if all_strings && seen.len() != ids.len() {
                        errors.push(issue("taskIds", "each task once"));
                    }
                } else {
                    errors.push(issue(
                        "taskIds",
                        &format!(
                            "Invalid input: expected array, received {}",
                            type_name(value)
                        ),
                    ));
                }
                input::check_keys(obj, &["taskIds"], &mut errors);
                json!({"taskIds":value})
            }
        };
        if errors.is_empty() {
            Ok(data)
        } else {
            Err(input::invalid(errors))
        }
    }
}

pub(in crate::resources::requirements) async fn forward(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    submit(&app, &id, &key, req, Operation::Forward)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
pub(in crate::resources::requirements) async fn follow_up(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    submit(&app, &id, &key, req, Operation::FollowUp)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

pub(super) struct Lineage {
    pub id: String,
    pub key: String,
    pub version: i32,
    pub company: String,
    pub project: String,
    pub predecessor: String,
    pub predecessor_key: String,
    pub predecessor_version: i32,
}

async fn lineage(
    ctx: &mut TenantScope,
    key: &str,
    expected: i64,
    op: Operation,
) -> Result<Lineage, Problem> {
    let s=sqlx::query("SELECT key,version,status,company_id::text,project_id::text,replaces_id::text FROM requirements WHERE id=$1::text::uuid FOR SHARE")
        .bind(key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let version: i32 = s.try_get("version")?;
    if i64::from(version) != expected {
        return Err(super::super::STALE);
    }
    let label: &str = s.try_get("key")?;
    let status: &str = s.try_get("status")?;
    let unavailable = |detail: String| {
        Problem::RequirementConflict("requirement_successor_unavailable", detail, None)
    };
    let Some(predecessor) = s.try_get::<Option<String>, _>("replaces_id")? else {
        let why = match op {
            Operation::Forward => "there are no tasks to carry forward to it.",
            Operation::FollowUp => "there is no earlier task to follow up.",
        };
        return Err(unavailable(format!(
            "{label} replaces no requirement, so {why}"
        )));
    };
    if status != "agreed" {
        let why = match op {
            Operation::Forward => "tasks are carried forward only to an agreed successor.",
            Operation::FollowUp => "follow-up tasks are created only on an agreed successor.",
        };
        return Err(unavailable(format!("{label} is {status}; {why}")));
    }
    let p=sqlx::query("SELECT version,key FROM requirements WHERE id=$1::text::uuid AND status='superseded' AND supersession='replaced' FOR SHARE")
        .bind(&predecessor).fetch_optional(&mut *ctx.tx).await?.ok_or_else(||unavailable(format!("{label} does not replace a requirement that was replaced.")))?;
    Ok(Lineage {
        id: key.to_owned(),
        key: label.to_owned(),
        version,
        company: s.try_get("company_id")?,
        project: s.try_get("project_id")?,
        predecessor,
        predecessor_key: p.try_get("key")?,
        predecessor_version: p.try_get("version")?,
    })
}

async fn submit(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
    op: Operation,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "requirement.write").await?;
    let key = uuid_param("requirementId", key)?;
    let expected = write::expected(req.headers())?;
    let mut data = op.parse(&req)?;
    data["expected"] = json!(expected);
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(body)).into_response());
    }
    let pair = lineage(&mut ctx, &key, expected, op).await?;
    let (status, body) = match op {
        Operation::Forward => (
            StatusCode::OK,
            super::forward::apply(&mut ctx, id, &pair, &data).await?,
        ),
        Operation::FollowUp => (
            StatusCode::CREATED,
            super::follow_up::create(&mut ctx, id, &pair, &data).await?,
        ),
    };
    idem.store_status(&mut ctx.tx, status, &body).await?;
    ctx.tx.commit().await?;
    Ok((status, Entity(body)).into_response())
}
