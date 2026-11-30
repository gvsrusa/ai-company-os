use super::{Resource, Tx, lookup, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId, parsed_uuid},
    request::JsonBody,
    tenants::{issue, type_name},
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};

fn expected(headers: &HeaderMap) -> Result<i64, Problem> {
    let value = headers
        .get(header::IF_MATCH)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim();
    if value.is_empty() {
        return Err(Problem::PreconditionRequired);
    }
    value
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 10
                && !s.starts_with('0')
                && s.bytes().all(|c| c.is_ascii_digit())
        })
        .and_then(|s| s.parse().ok())
        .ok_or(Problem::PreconditionFailed(
            "If-Match does not match the current version.",
            None,
        ))
}

fn changes(resource: Resource, input: Option<&Value>) -> Result<Map<String, Value>, Problem> {
    let invalid = |errors| Problem::InvalidInput("Request validation failed", Value::Array(errors));
    let obj = input.and_then(Value::as_object).ok_or_else(|| {
        invalid(vec![issue(
            "(body)",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(input)
            ),
        )])
    })?;
    let (fields, statuses): (&[&str], &[&str]) = match resource {
        Resource::Company => (
            &["name", "status"],
            &["draft", "active", "paused", "archived"],
        ),
        Resource::Project => (
            &["name", "description", "status", "objectiveId"],
            &["planned", "active", "paused", "archived"],
        ),
    };
    let mut errors = Vec::new();
    let mut out = Map::new();
    for &field in fields {
        let Some(value) = obj.get(field) else {
            continue;
        };
        if field == "objectiveId" && value.is_null() {
            out.insert(field.into(), Value::Null);
            continue;
        }
        if field == "status" && !value.as_str().is_some_and(|v| statuses.contains(&v)) {
            errors.push(issue(
                field,
                &format!(
                    "Invalid option: expected one of {}",
                    statuses
                        .iter()
                        .map(|s| json!(s).to_string())
                        .collect::<Vec<_>>()
                        .join("|")
                ),
            ));
            continue;
        }
        let Some(s) = value.as_str() else {
            errors.push(issue(
                field,
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(Some(value))
                ),
            ));
            continue;
        };
        let text = match field {
            "name" | "description" => {
                let text = s.trim_matches(|c: char| {
                    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
                });
                let limit = if field == "name" { 200 } else { 2000 };
                if field == "name" && text.is_empty() {
                    errors.push(issue(
                        field,
                        "Too small: expected string to have >=1 characters",
                    ));
                }
                if text.encode_utf16().count() > limit {
                    errors.push(issue(
                        field,
                        &format!("Too big: expected string to have <={limit} characters"),
                    ));
                }
                text
            }
            "objectiveId"
                if parsed_uuid(s).is_none()
                    && !matches!(
                        s,
                        "00000000-0000-0000-0000-000000000000"
                            | "ffffffff-ffff-ffff-ffff-ffffffffffff"
                    ) =>
            {
                errors.push(issue(field, "Invalid UUID"));
                s
            }
            _ => s,
        };
        out.insert(field.to_owned(), Value::String(text.to_owned()));
    }
    let extras: Vec<_> = obj
        .keys()
        .filter(|k| !fields.contains(&k.as_str()))
        .map(|k| json!(k).to_string())
        .collect();
    if !extras.is_empty() {
        let label = if extras.len() == 1 { "key" } else { "keys" };
        errors.push(issue(
            "(body)",
            &format!("Unrecognized {label}: {}", extras.join(", ")),
        ));
    }
    if !fields.iter().any(|field| obj.contains_key(*field)) {
        errors.push(issue(
            "(body)",
            &format!("at least one of {} is required", fields.join(", ")),
        ));
    }
    if errors.is_empty() {
        Ok(out)
    } else {
        Err(invalid(errors))
    }
}

async fn current(tx: &mut Tx, resource: Resource, id: &str) -> Result<i32, Problem> {
    let query = match resource {
        Resource::Company => "SELECT version FROM companies WHERE id=$1::text::uuid",
        Resource::Project => "SELECT version FROM projects WHERE id=$1::text::uuid",
    };
    sqlx::query_scalar(query)
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)
}

async fn update(
    app: &App,
    resource: Resource,
    key: &str,
    request: Request,
    id: &RequestId,
) -> Result<Response, Problem> {
    let action = match resource {
        Resource::Company => "company.update",
        Resource::Project => "project.update",
    };
    let (mut tx, tenant, user) = scope(app, request.headers(), None, action).await?;
    let key = uuid_param(resource.id_field(), key)?;
    let expected = expected(request.headers())?;
    let data = changes(
        resource,
        request.extensions().get::<JsonBody>().map(|v| &v.0),
    )?;
    let name = data.get("name").and_then(Value::as_str);
    let status = data.get("status").and_then(Value::as_str);
    let project_stale = "The project changed since you loaded it. Reload and retry.";
    let rows=match resource {
        Resource::Company=>sqlx::query("UPDATE companies SET name=COALESCE($3,name),status=COALESCE($4,status) WHERE id=$1::text::uuid AND version=$2::bigint")
            .bind(&key).bind(expected).bind(name).bind(status).execute(&mut *tx).await?,
        Resource::Project=>{
            let version=current(&mut tx,resource,&key).await?;
            if i64::from(version)!=expected {return Err(Problem::PreconditionFailed(project_stale,Some(version))); }
            sqlx::query("UPDATE projects SET name=COALESCE($3,name),status=COALESCE($4,status),description=COALESCE($5,description),
                  objective_id=CASE WHEN $6 THEN $7::text::uuid ELSE objective_id END WHERE id=$1::text::uuid AND version=$2::bigint")
                .bind(&key).bind(expected).bind(name).bind(status).bind(data.get("description").and_then(Value::as_str)).bind(data.contains_key("objectiveId"))
                .bind(data.get("objectiveId").and_then(Value::as_str)).execute(&mut *tx).await.map_err(|e| {
                    if e.as_database_error().is_some_and(|d| d.is_foreign_key_violation()) { Problem::ObjectiveMissing } else { e.into() }
                })?
        }
    };
    if rows.rows_affected() == 0 {
        return match resource {
            Resource::Company => Err(Problem::PreconditionFailed(
                "The company was modified by someone else. Reload and retry.",
                Some(current(&mut tx, resource, &key).await?),
            )),
            Resource::Project => Err(Problem::PreconditionFailed(project_stale, None)),
        };
    }
    let item = lookup(&mut tx, resource, &key).await?;
    let version = item["version"].as_i64().ok_or(Problem::Internal)? as i32;
    let changed: Vec<_> = data
        .keys()
        .map(|k| {
            if k == "objectiveId" {
                "objective_id"
            } else {
                k.as_str()
            }
        })
        .collect();
    let mut metadata = json!({"changed":changed,"fromVersion":expected,"toVersion":version});
    let (kind, event, mut payload) = match resource {
        Resource::Company => (
            "company",
            "CompanyUpdated",
            json!({"companyId":key,"changes":data}),
        ),
        Resource::Project => {
            metadata.as_object_mut().expect("object").extend(data);
            (
                "project",
                "ProjectUpdated",
                json!({"projectId":key,"companyId":item["companyId"],"objectiveId":item["objectiveId"]}),
            )
        }
    };
    sqlx::query("INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,resource_type,resource_id,correlation_id,event_metadata) VALUES ($1::text::uuid,'human',$2::text::uuid,$3,$4,$5::text::uuid,$6::text::uuid,$7::text::jsonb)")
      .bind(&tenant).bind(&user).bind(format!("{kind}.updated")).bind(kind).bind(&key).bind(&id.0).bind(metadata.to_string()).execute(&mut *tx).await?;
    payload["actorId"] = json!(user);
    payload["correlationId"] = json!(id.0);
    sqlx::query("INSERT INTO outbox_events (tenant_id,event_type,aggregate_type,aggregate_id,aggregate_version,payload) VALUES ($1::text::uuid,$2,$3,$4::text::uuid,$5,$6::text::jsonb)")
        .bind(&tenant).bind(event).bind(kind).bind(&key).bind(version).bind(payload.to_string()).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(([(header::ETAG, format!("\"{version}\""))], Entity(item)).into_response())
}

pub async fn company(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    request: Request,
) -> Response {
    update(&app, Resource::Company, &key, request, &id)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
pub async fn project(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    request: Request,
) -> Response {
    update(&app, Resource::Project, &key, request, &id)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
