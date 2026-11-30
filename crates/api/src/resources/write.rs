use super::input::fields;
use super::{Resource, Tx, lookup, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    request::JsonBody,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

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
    let data = fields(
        resource,
        request.extensions().get::<JsonBody>().map(|v| &v.0),
        false,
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
    let (kind, event, payload) = match resource {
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
    Change {
        tenant: &tenant,
        user: &user,
        id,
        key: &key,
        kind,
        version,
    }
    .record(&mut tx, "updated", event, metadata, payload)
    .await?;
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

struct Change<'a> {
    tenant: &'a str,
    user: &'a str,
    id: &'a RequestId,
    key: &'a str,
    kind: &'static str,
    version: i32,
}
impl Change<'_> {
    async fn record(
        &self,
        tx: &mut Tx,
        verb: &str,
        event: &str,
        metadata: Value,
        mut payload: Value,
    ) -> Result<(), Problem> {
        let Self {
            tenant,
            user,
            id,
            key,
            kind,
            version,
        } = *self;
        sqlx::query("INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,resource_type,resource_id,correlation_id,event_metadata) VALUES ($1::text::uuid,'human',$2::text::uuid,$3,$4,$5::text::uuid,$6::text::uuid,$7::text::jsonb)")
      .bind(tenant).bind(user).bind(format!("{kind}.{verb}")).bind(kind).bind(key).bind(&id.0).bind(metadata.to_string()).execute(&mut **tx).await?;
        payload["actorId"] = json!(user);
        payload["correlationId"] = json!(id.0);
        sqlx::query("INSERT INTO outbox_events (tenant_id,event_type,aggregate_type,aggregate_id,aggregate_version,payload) VALUES ($1::text::uuid,$2,$3,$4::text::uuid,$5,$6::text::jsonb)")
        .bind(tenant).bind(event).bind(kind).bind(key).bind(version).bind(payload.to_string()).execute(&mut **tx).await?;
        Ok(())
    }
}

fn response(status: axum::http::StatusCode, body: Value) -> Result<Response, Problem> {
    let version = body["version"].as_i64().ok_or(Problem::Internal)?;
    Ok((
        status,
        [(header::ETAG, format!("\"{version}\""))],
        Entity(body),
    )
        .into_response())
}

async fn create(
    app: &App,
    resource: Resource,
    parent: &str,
    req: Request,
    id: &RequestId,
) -> Result<Response, Problem> {
    let (tenant_param, action) = match resource {
        Resource::Company => (Some(parent), "company.create"),
        Resource::Project => (None, "project.create"),
    };
    let (mut tx, tenant, user) = scope(app, req.headers(), tenant_param, action).await?;
    let company_id = match resource {
        Resource::Project => Some(uuid_param("companyId", parent)?),
        Resource::Company => None,
    };
    let data = Value::Object(fields(
        resource,
        req.extensions().get::<JsonBody>().map(|v| &v.0),
        true,
    )?);
    let idem = crate::idempotency::PostKey::new(
        req.headers(),
        &user,
        Some(&tenant),
        req.uri().path(),
        &data,
    )?;
    if let Some((status, body)) = idem.replay(&mut tx).await? {
        tx.commit().await?;
        return response(status, body);
    }
    let slug = data["slug"].as_str();
    let name = data["name"].as_str();
    let status = data["status"].as_str();
    let (key, kind, event): (String, _, _) = match company_id.as_deref() {
        None => {
            let result=sqlx::query_scalar("INSERT INTO companies(tenant_id,slug,name,status) VALUES ($1::text::uuid,$2,$3,$4) RETURNING id::text")
                .bind(&tenant).bind(slug).bind(name).bind(status).fetch_one(&mut *tx).await.map_err(|e| {
                    if e.as_database_error().is_some_and(|d| d.is_unique_violation()) {Problem::ResourceConflict("A company with this slug already exists in the tenant.")} else {e.into()}
                })?;
            (result, "company", "CompanyCreated")
        }
        Some(company) => {
            let visible: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM companies WHERE id=$1::text::uuid)",
            )
            .bind(company)
            .fetch_one(&mut *tx)
            .await?;
            if !visible {
                return Err(Problem::Missing);
            }
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
                .bind(format!("project-create:{company}"))
                .execute(&mut *tx)
                .await?;
            if data["onlyIfFirst"].as_bool() == Some(true) {
                let exists: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM projects WHERE company_id=$1::text::uuid)",
                )
                .bind(company)
                .fetch_one(&mut *tx)
                .await?;
                if exists {
                    return Err(Problem::FirstProjectExists);
                }
            }
            let result=sqlx::query_scalar("INSERT INTO projects(tenant_id, company_id, slug, name, status, description, objective_id)
                 VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7::text::uuid) RETURNING id::text")
                .bind(&tenant).bind(company).bind(slug).bind(name).bind(status).bind(data["description"].as_str()).bind(data["objectiveId"].as_str()).fetch_one(&mut *tx).await.map_err(|e| {
                    match e.as_database_error() {
                        Some(d) if d.is_unique_violation() => Problem::ResourceConflict("A project with this slug already exists in the company."),
                        Some(d) if d.is_foreign_key_violation() => Problem::ObjectiveMissing,
                        _ => e.into(),
                    }
                })?;
            (result, "project", "ProjectCreated")
        }
    };
    let item = lookup(&mut tx, resource, &key).await?;
    let version = item["version"].as_i64().ok_or(Problem::Internal)? as i32;
    let mut metadata = json!({"slug":slug,"name":name,"status":status});
    let mut payload = json!({"slug":slug,resource.id_field():key});
    if let Some(company) = company_id {
        metadata["companyId"] = json!(company);
        metadata["objectiveId"] = item["objectiveId"].clone();
        payload["companyId"] = json!(company);
    }
    Change {
        tenant: &tenant,
        user: &user,
        id,
        key: &key,
        kind,
        version,
    }
    .record(&mut tx, "created", event, metadata, payload)
    .await?;
    idem.store(&mut tx, &item).await?;
    tx.commit().await?;
    response(axum::http::StatusCode::CREATED, item)
}
pub async fn new_company(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(parent): Path<String>,
    req: Request,
) -> Response {
    create(&app, Resource::Company, &parent, req, &id)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
pub async fn new_project(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(parent): Path<String>,
    req: Request,
) -> Response {
    create(&app, Resource::Project, &parent, req, &id)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
