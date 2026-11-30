use crate::{
    App,
    http::{JsonBytes, Problem, RequestId},
    identity::user_tx,
    resources::{change::Change, input, scope, secrets::credential, uuid_param},
    tenants::issue,
};
use aicos_integrations::Failure;
use aicos_outbound::{Failure as NetworkFailure, policy::Policy};
use axum::{
    extract::{Extension, Path, Request, State},
    response::{IntoResponse, Response},
};
use serde_json::json;
use sqlx::Row;
const ROW_CAP: u32 = 1000;
const BYTE_CAP: u32 = 1024 * 1024;

pub(in crate::resources) fn failure(f: Failure, secret: &str) -> String {
    let detail = match f {
        Failure::Refused(m)
        | Failure::Unavailable(m)
        | Failure::Network(NetworkFailure::Refused(m) | NetworkFailure::Unavailable(m)) => m,
        Failure::Network(NetworkFailure::TooLarge(n)) => {
            format!("the response is larger than {n} bytes")
        }
    };
    redact(detail, secret)
}

pub(in crate::resources) fn redact(detail: String, secret: &str) -> String {
    let redacted = if secret.encode_utf16().count() >= 8 {
        detail.replace(secret, "[REDACTED]")
    } else {
        detail
    };
    String::from_utf16_lossy(&redacted.encode_utf16().take(500).collect::<Vec<_>>())
}

pub(super) async fn query(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    run_query(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn run_query(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "integration.query").await?;
    let key = uuid_param("connectionId", key)?;
    let obj = input::object(&req)?;
    let mut errors = vec![];
    let sql = input::text(obj.get("query"), "query", 1, 2000, &mut errors);
    input::check_keys(obj, &["query"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let sql = sql.ok_or(Problem::Internal)?;
    if let Err(Failure::Refused(problem)) = aicos_integrations::validate(sql) {
        return Err(Problem::ValidationDetail(
            format!("The query is not allowed: {problem}."),
            json!([issue("query", &problem)]),
        ));
    }
    let row = sqlx::query(
        "SELECT provider,status,credential_ref,company_id::text,allow_private_network
         FROM connections WHERE id=$1::text::uuid",
    )
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    if row.try_get::<&str, _>("provider")? != "postgres" {
        return Err(Problem::ResourceConflict(
            "Only database connections can be queried.",
        ));
    }
    let status: &str = row.try_get("status")?;
    if status != "active" {
        return Err(Problem::LifecycleConflict(format!(
            "The connection is {status}; verify an active connection first."
        )));
    }
    let secret = credential(
        app,
        &mut ctx,
        row.try_get("company_id")?,
        row.try_get("credential_ref")?,
        "this service",
    )
    .await?
    .filter(|s| !s.is_empty())
    .ok_or(Problem::ResourceConflict(
        "The connection has no credential.",
    ))?;
    let allow = app.loopback_integrations && row.try_get("allow_private_network")?;
    ctx.tx.commit().await?;
    let result = app
        .external_db
        .query(
            &secret,
            Policy {
                allow_loopback: allow,
                allow_private: allow,
            },
            sql,
            ROW_CAP,
            BYTE_CAP,
        )
        .await
        .map_err(|f| Problem::LifecycleConflict(failure(f, &secret)))?;
    let bytes = aicos_integrations::data::query_document(&result, ROW_CAP)
        .map_err(|_| Problem::Internal)?;
    let mut tx = user_tx(app, &ctx.user).await?;
    sqlx::query("SELECT set_config('app.tenant_id',$1,true)")
        .bind(&ctx.tenant)
        .execute(&mut *tx)
        .await?;
    let digest = hex::encode(ring::digest::digest(&ring::digest::SHA256, sql.as_bytes()));
    let meta = json!({"queryDigest":format!("sha256:{digest}"),"rows":result.rows.len(),"truncated":result.truncated});
    let mut payload = meta.clone();
    payload["id"] = json!(key);
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "connection",
        version: 1,
    }
    .record(
        &mut tx,
        "connection.queried",
        "ConnectionQueried",
        meta,
        payload,
    )
    .await?;
    tx.commit().await?;
    Ok(JsonBytes(bytes).into_response())
}
