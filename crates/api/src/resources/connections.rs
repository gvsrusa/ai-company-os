//! Registered connections and their permitted read-only MCP tools.
mod create;
mod export;
pub(super) mod github;
mod query;
mod verify;
use super::{TenantScope, change::Change, ensure_company, input, scope, uuid_param, write};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    tenants::{issue, type_name},
};
use axum::{
    Router,
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use chrono::{DateTime, SecondsFormat, Utc};
pub(crate) use github::client as github_client;
pub(super) use query::redact;
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/connections",
            get(list).post(create::create),
        )
        .route(
            "/v1/connections/{connection_id}/verify",
            post(verify::verify),
        )
        .route("/v1/connections/{connection_id}/query", post(query::query))
        .route(
            "/v1/connections/{connection_id}/exports",
            post(export::request),
        )
        .route("/v1/connections/{connection_id}/revoke", post(mutate))
        .route("/v1/connections/{connection_id}/tool-policy", put(mutate))
}

macro_rules! columns {
    () => {
        "id::text, company_id::text, provider, alias, display_name, credential_ref,
         webhook_secret_ref, config::text, allow_private_network, status, account_login,
         capabilities, discovered_tools::text, read_only_tools, last_verified_at, last_error,
         revoked_at, version, created_at"
    };
}

pub(super) use columns;

fn iso(time: DateTime<Utc>) -> String {
    time.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn tools(row: &PgRow) -> Result<Vec<Value>, Problem> {
    serde_json::from_str(row.try_get::<&str, _>("discovered_tools")?).map_err(|_| Problem::Internal)
}

fn connection(row: &PgRow) -> Result<Value, Problem> {
    let read_only: Vec<String> = row.try_get("read_only_tools")?;
    let config: Value =
        serde_json::from_str(row.try_get("config")?).map_err(|_| Problem::Internal)?;
    let tools=tools(row)?.into_iter().map(|tool|{
        let name=tool["name"].as_str().ok_or(Problem::Internal)?;
        Ok(json!({"name":name,"description":tool["description"],"readOnly":read_only.iter().any(|s|s==name)}))
    }).collect::<Result<Vec<_>,Problem>>()?;
    Ok(json!({
        "id": row.try_get::<&str, _>("id")?,
        "companyId": row.try_get::<&str, _>("company_id")?,
        "provider": row.try_get::<&str, _>("provider")?,
        "alias": row.try_get::<Option<&str>, _>("alias")?,
        "displayName": row.try_get::<&str, _>("display_name")?,
        "credentialRef": row.try_get::<Option<&str>, _>("credential_ref")?,
        "webhookSecretRef": row.try_get::<Option<&str>, _>("webhook_secret_ref")?,
        "config": config,
        "allowPrivateNetwork": row.try_get::<bool, _>("allow_private_network")?,
        "status": row.try_get::<&str, _>("status")?,
        "accountLogin": row.try_get::<Option<&str>, _>("account_login")?,
        "capabilities": row.try_get::<Vec<String>, _>("capabilities")?,
        "tools": tools,
        "lastVerifiedAt": row.try_get::<Option<DateTime<Utc>>, _>("last_verified_at")?.map(iso),
        "lastError": row.try_get::<Option<&str>, _>("last_error")?,
        "revokedAt": row.try_get::<Option<DateTime<Utc>>, _>("revoked_at")?.map(iso),
        "version": row.try_get::<i32, _>("version")?,
        "createdAt": iso(row.try_get("created_at")?),
    }))
}

async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "catalog.read").await?;
        let company = uuid_param("companyId", &key)?;
        ensure_company(&mut ctx.tx, &company).await?;
        let rows = sqlx::query(concat!(
            "SELECT ",
            columns!(),
            " FROM connections WHERE company_id=$1::text::uuid ORDER BY created_at"
        ))
        .bind(company)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let items = rows.iter().map(connection).collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok(Entity(json!({"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}

fn policy(req: &Request) -> Result<Vec<String>, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let mut names = vec![];
    let value = obj.get("readOnlyTools");
    if let Some(items) = value.and_then(Value::as_array) {
        for (i, item) in items.iter().enumerate() {
            let path = format!("readOnlyTools.{i}");
            match item.as_str() {
                Some(name)
                    if (1..=64).contains(&name.len())
                        && name
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b)) =>
                {
                    names.push(name.to_owned())
                }
                Some(_) => errors.push(issue(
                    &path,
                    "Invalid string: must match pattern /^[A-Za-z0-9_.-]{1,64}$/",
                )),
                None => errors.push(issue(
                    &path,
                    &format!(
                        "Invalid input: expected string, received {}",
                        type_name(Some(item))
                    ),
                )),
            }
        }
        if items.len() > 100 {
            errors.push(issue(
                "readOnlyTools",
                "Too big: expected array to have <=100 items",
            ));
        }
    } else {
        errors.push(issue(
            "readOnlyTools",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(value)
            ),
        ));
    }
    input::check_keys(obj, &["readOnlyTools"], &mut errors);
    if errors.is_empty() {
        Ok(names)
    } else {
        Err(input::invalid(errors))
    }
}

async fn mutate(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    update(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn update(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let TenantScope {
        mut tx,
        user,
        tenant,
        ..
    } = scope(app, req.headers(), None, "integration.manage").await?;
    let key = uuid_param("connectionId", key)?;
    let version = write::expected(req.headers())?;
    let desired = if req.method() == Method::PUT {
        Some(policy(&req)?)
    } else {
        None
    };
    let row = sqlx::query(concat!(
        "SELECT ",
        columns!(),
        " FROM connections WHERE id=$1::text::uuid FOR UPDATE"
    ))
    .bind(&key)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(Problem::Missing)?;
    if i64::from(row.try_get::<i32, _>("version")?) != version {
        return Err(Problem::PreconditionFailed(
            "If-Match does not match the current version.",
            None,
        ));
    }
    let revoked = row.try_get::<&str, _>("status")? == "revoked";
    let (action, event, metadata, updated) = if let Some(mut names) = desired {
        if row.try_get::<&str, _>("provider")? != "mcp" {
            return Err(Problem::ResourceConflict(
                "Only MCP connections have a tool policy.",
            ));
        }
        if revoked {
            return Err(Problem::ResourceConflict("This connection is revoked."));
        }
        let known = tools(&row)?;
        let unknown = names
            .iter()
            .filter(|n| !known.iter().any(|t| t["name"].as_str() == Some(n)))
            .map(|n| issue("readOnlyTools", &format!("{n} was not discovered")))
            .collect::<Vec<_>>();
        if !unknown.is_empty() {
            return Err(Problem::InvalidInput(
                "Only discovered tools can be marked read-only.",
                Value::Array(unknown),
            ));
        }
        names.sort_unstable();
        names.dedup();
        let updated = sqlx::query(concat!(
            "UPDATE connections SET read_only_tools=$2 WHERE id=$1::text::uuid RETURNING ",
            columns!()
        ))
        .bind(&key)
        .bind(&names)
        .fetch_one(&mut *tx)
        .await?;
        (
            "connection.tool_policy_set",
            "ConnectionToolPolicySet",
            json!({"readOnlyTools":names}),
            updated,
        )
    } else {
        if revoked {
            return Err(Problem::ResourceConflict(
                "This connection is already revoked.",
            ));
        }
        let updated=sqlx::query(concat!("UPDATE connections SET status='revoked',revoked_at=clock_timestamp(),revoked_by=$2::text::uuid WHERE id=$1::text::uuid RETURNING ",columns!()))
            .bind(&key).bind(&user).fetch_one(&mut *tx).await?;
        (
            "connection.revoked",
            "ConnectionRevoked",
            json!({"provider":row.try_get::<&str,_>("provider")?,"alias":row.try_get::<Option<&str>,_>("alias")?}),
            updated,
        )
    };
    let mut payload = metadata.clone();
    payload["id"] = json!(key);
    Change {
        tenant: &tenant,
        user: &user,
        id,
        key: &key,
        kind: "connection",
        version: 1,
    }
    .record(&mut tx, action, event, metadata, payload)
    .await?;
    let body = connection(&updated)?;
    tx.commit().await?;
    write::response(StatusCode::OK, body)
}
