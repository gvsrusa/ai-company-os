mod agents;
pub(super) use agents::pool_status;
mod endpoints;
pub(super) mod grants;
mod policy_write;
use super::*;
use crate::idempotency::PostKey;
use crate::tenants::{issue, type_name};
use axum::extract::Request;
use axum::{
    Router,
    routing::{MethodRouter, get},
};

const ENDPOINT: &str = concat!(
    include_str!("runtime_config/endpoints.sql"),
    " WHERE id=$1::text::uuid"
);
const AGENT: &str = concat!(
    include_str!("runtime_config/agents.sql"),
    " WHERE id=$1::text::uuid"
);

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/agents",
            read(View::Agents).post(agents::create),
        )
        .route(
            "/v1/agents/{agent_id}",
            read(View::Agent).patch(agents::update),
        )
        .route(
            "/v1/agents/{agent_id}/mcp-grants/{connection_id}",
            get(grants::mcp_grant::show).put(grants::mcp_grant::save),
        )
        .route(
            "/v1/companies/{company_id}/execution-policy",
            read(View::Policy).put(policy_write::save),
        )
        .route(
            "/v1/companies/{company_id}/model-endpoints",
            read(View::Endpoints).post(endpoints::create),
        )
        .route(
            "/v1/model-endpoints/{endpoint_id}",
            read(View::Endpoint).patch(endpoints::update),
        )
        .route(
            "/v1/companies/{company_id}/model-route-verifications",
            get(endpoints::verify::list).post(endpoints::verify::create),
        )
}

fn parse(raw: String) -> Result<Value, Problem> {
    serde_json::from_str(&raw).map_err(|_| Problem::Internal)
}
async fn one(tx: &mut Tx, sql: &'static str, key: &str) -> Result<Value, Problem> {
    let raw = sqlx::query_scalar(sql)
        .bind(key)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    parse(raw)
}
#[derive(Clone, Copy)]
enum View {
    Agents,
    Agent,
    Policy,
    Endpoints,
    Endpoint,
}
fn read(view: View) -> MethodRouter<App> {
    get(
        move |State(app): State<App>,
              Extension(id): Extension<RequestId>,
              Path(key): Path<String>,
              headers: HeaderMap| async move {
            view.read(&app, &headers, &key)
                .await
                .unwrap_or_else(|e| e.response(&id))
        },
    )
}
impl View {
    async fn read(self, app: &App, headers: &HeaderMap, key: &str) -> Result<Response, Problem> {
        let mut ctx = scope(app, headers, None, "run.read").await?;
        let field = match self {
            Self::Agent => "agentId",
            Self::Endpoint => "endpointId",
            _ => "companyId",
        };
        let key = uuid_param(field, key)?;
        if field == "companyId" {
            ensure_company(&mut ctx.tx, &key).await?;
        }
        let body = match self {
            Self::Agent => one(&mut ctx.tx, AGENT, &key).await?,
            Self::Endpoint => one(&mut ctx.tx, ENDPOINT, &key).await?,
            Self::Policy => policy(&mut ctx.tx, &key).await?,
            Self::Agents | Self::Endpoints => {
                let sql = if matches!(self, Self::Agents) {
                    concat!(
                        include_str!("runtime_config/agents.sql"),
                        " WHERE company_id=$1::text::uuid ORDER BY name LIMIT 500"
                    )
                } else {
                    concat!(
                        include_str!("runtime_config/endpoints.sql"),
                        " WHERE company_id=$1::text::uuid ORDER BY alias LIMIT 200"
                    )
                };
                let rows: Vec<String> = sqlx::query_scalar(sql)
                    .bind(key)
                    .fetch_all(&mut *ctx.tx)
                    .await?;
                let items = rows.into_iter().map(parse).collect::<Result<Vec<_>, _>>()?;
                json!({"items":items})
            }
        };
        ctx.tx.commit().await?;
        Ok(if matches!(self, Self::Endpoint | Self::Policy) {
            write::versioned(body)
        } else {
            Entity(body).into_response()
        })
    }
}

pub(super) async fn policy(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let saved: Option<String> = sqlx::query_scalar(include_str!("runtime_config/policy.sql"))
        .bind(key)
        .fetch_optional(&mut **tx)
        .await?;
    saved.map(parse).unwrap_or_else(||Ok(json!({
        "companyId":key,"isDefault":true,"version":0,"allowedTools":["catalog_search","task_details"],
        "allowedModelRoutes":["ollama:qwen3:4b"],"maxSteps":8,"maxToolCalls":10,"maxTotalTokens":60000,
        "maxDurationSeconds":600,"maxCostMicros":1000000,"routing":"ordered","sandboxNetwork":"none"
    })))
}
