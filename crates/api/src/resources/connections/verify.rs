use super::{columns, connection, github, query};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    identity::user_tx,
    resources::{change::Change, scope, secrets::credential, uuid_param},
};
use aicos_integrations::{mcp, rest};
use aicos_outbound::policy::Policy;
use axum::{
    extract::{Extension, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};

struct Active {
    login: Option<String>,
    capabilities: &'static [&'static str],
    tools: Option<(String, Vec<String>)>,
}

enum Verification {
    Active(Active),
    Failed(String),
}
type Check = Result<Verification, Problem>;

pub(super) async fn verify(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    run(&app, &id, &key, &headers)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn run(
    app: &App,
    id: &RequestId,
    key: &str,
    headers: &HeaderMap,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "integration.manage").await?;
    let key = uuid_param("connectionId", key)?;
    let row = sqlx::query(concat!(
        "SELECT ",
        columns!(),
        " FROM connections WHERE id=$1::text::uuid"
    ))
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    if row.try_get::<&str, _>("status")? == "revoked" {
        return Err(Problem::ResourceConflict("This connection is revoked."));
    }
    let is_github = row.try_get::<&str, _>("provider")? == "github";
    let reference: Option<&str> = row.try_get("credential_ref")?;
    if is_github && reference.is_none() {
        return Err(Problem::ResourceConflict(
            "The connection has no credential.",
        ));
    }
    let token = credential(
        app,
        &mut ctx,
        row.try_get("company_id")?,
        reference,
        if is_github { "the API" } else { "this service" },
    )
    .await;
    ctx.tx.commit().await?;
    let result = match token {
        Ok(token) => probe(app, &row, token.as_ref().map(|v| v.as_str())).await?,
        Err(Problem::LifecycleConflict(message)) => {
            Verification::Failed(query::redact(message, ""))
        }
        Err(e) => return Err(e),
    };
    let mut tx = user_tx(app, &ctx.user).await?;
    sqlx::query("SELECT set_config('app.tenant_id',$1,true)")
        .bind(&ctx.tenant)
        .execute(&mut *tx)
        .await?;
    let updated = match result {
        Verification::Failed(reason) => {
            sqlx::query(concat!(
                "UPDATE connections SET status='failed', last_error=$2
             WHERE id=$1::text::uuid AND status<>'revoked' RETURNING ",
                columns!()
            ))
            .bind(&key)
            .bind(reason)
            .fetch_optional(&mut *tx)
            .await?
        }
        Verification::Active(active) => {
            let (tools, readonly) = active.tools.unzip();
            sqlx::query(concat!(
                "UPDATE connections SET status='active', last_error=NULL, last_verified_at=$2,
                 account_login=COALESCE($3,account_login), capabilities=$4,
                 discovered_tools=COALESCE($5::text::jsonb,discovered_tools),
                 read_only_tools=COALESCE($6,read_only_tools)
                 WHERE id=$1::text::uuid AND status<>'revoked' RETURNING ",
                columns!()
            ))
            .bind(&key)
            .bind(chrono::Utc::now())
            .bind(active.login)
            .bind(active.capabilities)
            .bind(tools)
            .bind(readonly)
            .fetch_optional(&mut *tx)
            .await?
        }
    }
    .ok_or(Problem::ResourceConflict(
        "This connection was revoked meanwhile.",
    ))?;
    let body = connection(&updated)?;
    let meta = json!({"status":body["status"],"accountLogin":body["accountLogin"]});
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
        "connection.verified",
        "ConnectionVerified",
        meta,
        payload,
    )
    .await?;
    tx.commit().await?;
    Ok(Entity(body).into_response())
}

async fn probe(app: &App, row: &PgRow, token: Option<&str>) -> Check {
    let allow = app.loopback_integrations && row.try_get("allow_private_network")?;
    let policy = Policy {
        allow_private: allow,
        allow_loopback: allow,
    };
    let config: Value =
        serde_json::from_str(row.try_get("config")?).map_err(|_| Problem::Internal)?;
    let mut active = Active {
        login: None,
        capabilities: &[],
        tools: None,
    };
    let secret = token.unwrap_or_default();
    match row.try_get::<&str, _>("provider")? {
        "postgres" => {
            if secret.is_empty() {
                return Ok(Verification::Failed(
                    "the connection has no credential".into(),
                ));
            }
            match app.external_db.verify(secret, policy).await {
                Ok(login) => active.login = Some(login),
                Err(e) => return Ok(Verification::Failed(query::failure(e, secret))),
            }
            active.capabilities = &["sql.read"];
        }
        "http" => {
            let base = config["baseUrl"].as_str().ok_or(Problem::Internal)?;
            match rest::probe(&app.outbound, base, policy, token).await {
                Ok((host, _)) => active.login = Some(host),
                Err(rest::ProbeError::Credential(code)) => {
                    return Ok(Verification::Failed(format!(
                        "the service refused the credential (HTTP {code})"
                    )));
                }
                Err(rest::ProbeError::Network(e)) => {
                    return Ok(Verification::Failed(query::failure(
                        aicos_integrations::Failure::Network(e),
                        secret,
                    )));
                }
                Err(rest::ProbeError::InvalidUrl) => return Err(Problem::Internal),
            }
            active.capabilities = &["http.read", "http.write"];
        }
        "mcp" => {
            let endpoint = config["endpointUrl"].as_str().ok_or(Problem::Internal)?;
            let mcp = mcp::Client::new(endpoint.into(), token.map(str::to_owned), policy, None);
            let info = match mcp.connect(&app.outbound).await {
                Ok(text) => serde_json::from_str::<Value>(&text).map_err(|_| Problem::Internal)?,
                Err(e) => return mcp_failure(e, secret),
            };
            let tools = match mcp.list(&app.outbound).await {
                Ok(tools) => tools,
                Err(e) => return mcp_failure(e, secret),
            };
            let discovered: Vec<Value> =
                serde_json::from_str(&tools).map_err(|_| Problem::Internal)?;
            let mut readonly: Vec<String> = row.try_get("read_only_tools")?;
            readonly.retain(|n| {
                discovered
                    .iter()
                    .any(|tool| tool["name"].as_str() == Some(n))
            });
            active.tools = Some((tools, readonly));
            active.login = Some(format!(
                "{} {}",
                info["serverName"].as_str().ok_or(Problem::Internal)?,
                info["serverVersion"].as_str().ok_or(Problem::Internal)?
            ));
            active.capabilities = &["mcp.tools"];
        }
        "github" => {
            let unavailable = || {
                Problem::NotReadyDetail(
                    "GitHub is unavailable right now. Try again shortly.".into(),
                )
            };
            active.login =
                match github::identity(app.provider_http.as_ref().ok_or_else(unavailable)?, secret)
                    .await
                {
                    Ok(login) => login,
                    Err(github::Failure::Temporary) => {
                        return Err(unavailable());
                    }
                    Err(github::Failure::Rejected(reason)) => {
                        return Ok(Verification::Failed(query::redact(reason, secret)));
                    }
                };
            active.capabilities = &[
                "read",
                "branch",
                "commit",
                "pull_request",
                "checks",
                "webhooks",
                "workflow_runs",
                "deployments",
                "compare",
            ];
        }
        provider => {
            return Ok(Verification::Failed(format!(
                "Unsupported provider {provider}."
            )));
        }
    }
    Ok(Verification::Active(active))
}

fn mcp_failure(error: mcp::Error, secret: &str) -> Check {
    let reason = match error {
        mcp::Error::Protocol(m) | mcp::Error::Transient(m) | mcp::Error::Network(m) => m,
        mcp::Error::Rpc(units) => String::from_utf16_lossy(&units),
        mcp::Error::InvalidTool => return Err(Problem::Internal),
    };
    Ok(Verification::Failed(query::redact(reason, secret)))
}
