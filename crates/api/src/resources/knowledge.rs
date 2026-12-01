//! Versioned company knowledge, provenance, visibility and freshness.
mod fields;
pub(super) mod ingest;
mod quarantine;
mod receipts;
mod recovery;
mod review_fields;
mod reviews;
mod search;
mod version;
use super::*;
use crate::{idempotency::PostKey, tenants::issue};
use axum::{
    Router,
    extract::Request,
    http::StatusCode,
    routing::{get, post},
};
use chrono::{DateTime, Utc};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/knowledge/ingest-failures/{failure_id}/rebuild",
            post(recovery::rebuild),
        )
        .route(
            "/v1/companies/{company_id}/knowledge/ingest-failures",
            get(recovery::list),
        )
        .route(
            "/v1/knowledge/{knowledge_id}/accepted-work/reviews",
            post(reviews::decide),
        )
        .route(
            "/v1/knowledge/{knowledge_id}/accepted-work",
            get(receipts::accepted),
        )
        .route(
            "/v1/tasks/{task_id}/knowledge-origin",
            get(receipts::origin),
        )
        .route(
            "/v1/agent-runs/{run_id}/knowledge-changes",
            get(receipts::changes),
        )
        .route(
            "/v1/agent-runs/{run_id}/knowledge-received",
            get(receipts::for_run),
        )
        .route(
            "/v1/knowledge/{knowledge_id}/receipts",
            get(receipts::for_item),
        )
        .route("/v1/companies/{company_id}/knowledge", post(create))
        .route(
            "/v1/companies/{company_id}/knowledge/search",
            get(search::find),
        )
        .route(
            "/v1/knowledge/{knowledge_id}",
            get(read).patch(version::update),
        )
        .route(
            "/v1/knowledge/{knowledge_id}/invalidate",
            post(version::invalidate),
        )
        // ADR-0199: quarantine, its visible impact, and read-only reflection proposals.
        .route(
            "/v1/knowledge/{knowledge_id}/quarantine",
            get(quarantine::view).post(quarantine::quarantine),
        )
        .route(
            "/v1/companies/{company_id}/knowledge-quarantines",
            get(quarantine::list_quarantines),
        )
        .route(
            "/v1/agent-runs/{run_id}/reflection-proposals",
            post(quarantine::propose),
        )
        .route(
            "/v1/companies/{company_id}/reflection-proposals",
            get(quarantine::list_proposals),
        )
        .route(
            "/v1/reflection-proposals/{proposal_id}/decision",
            post(quarantine::decide),
        )
}
fn restricted(ctx: &TenantScope) -> bool {
    matches!(ctx.role.as_str(), "owner" | "admin")
}
fn invalid(key: &str, message: &'static str) -> Problem {
    Problem::InvalidInput(message, json!([issue(key, message)]))
}
async fn item(ctx: &mut TenantScope, key: &str, now: i64) -> Result<Value, Problem> {
    let doc: String = sqlx::query_scalar(include_str!("knowledge/item.sql"))
        .bind(key)
        .bind(restricted(ctx))
        .bind(now)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    serde_json::from_str(&doc).map_err(|_| Problem::Internal)
}
async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "knowledge.read").await?;
        let key = uuid_param("knowledgeId", &key)?;
        let dto = item(&mut ctx, &key, Utc::now().timestamp_millis()).await?;
        ctx.tx.commit().await?;
        Ok(write::versioned(dto))
    }
    .await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
async fn audit(
    ctx: &mut TenantScope,
    id: &RequestId,
    key: &str,
    action: &str,
    event: &str,
    metadata: Value,
    payload: Value,
) -> Result<(), Problem> {
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key,
        kind: "knowledge_item",
        version: 1,
    }
    .record(&mut ctx.tx, action, event, metadata, payload)
    .await
}
fn millis(v: &Value) -> Option<i64> {
    v.as_str()
        .and_then(aicos_stop_reports::report_timestamp_millis)
}
async fn insert(
    ctx: &mut TenantScope,
    company: &str,
    body: &Value,
    now: i64,
    origin: Option<&Value>,
) -> Result<String, Problem> {
    if body["classification"] == "restricted" && !restricted(ctx) {
        return Err(Problem::ForbiddenDetail(
            "Only owners and admins can record restricted knowledge.",
        ));
    }
    if !fields::sourced(&body["kind"], &body["sourceType"], &body["sourceUri"]) {
        return Err(invalid("sourceUri", fields::FACT));
    }
    let captured = millis(&body["capturedAt"]).unwrap_or(now);
    let valid = millis(&body["validUntil"]);
    if captured > now + 60000 {
        return Err(invalid("capturedAt", "capturedAt cannot be in the future"));
    }
    if valid.is_some_and(|t| t <= captured) {
        return Err(invalid("validUntil", "validUntil must be after capturedAt"));
    }
    let attr = |key: &str| body[key].as_str();
    let src = |typ: &str| {
        origin
            .filter(|o| o["type"] == typ)
            .and_then(|o| o["id"].as_str())
    };
    sqlx::query_scalar("INSERT INTO knowledge_items (tenant_id,company_id,scope_type,scope_id,kind,title,body,source_type,source_uri,source_revision,captured_at,valid_until,classification,author_type,author_id,origin_task_id,origin_interface_version_id,created_at)
        VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5,$6,$7,$8,$9,$10,$11,$12,$13,'human',$14::text::uuid,$15::text::uuid,$16::text::uuid,CASE WHEN $17 THEN clock_timestamp() ELSE now() END) RETURNING id::text")
        .bind(&ctx.tenant).bind(company).bind(attr("scopeType")).bind(attr("scopeId")).bind(attr("kind")).bind(attr("title")).bind(attr("body"))
        .bind(attr("sourceType")).bind(attr("sourceUri")).bind(attr("sourceRevision")).bind(DateTime::from_timestamp_millis(captured)).bind(valid.and_then(DateTime::from_timestamp_millis))
        .bind(attr("classification")).bind(&ctx.user).bind(src("task")).bind(src("interface_version")).bind(origin.is_some()).fetch_one(&mut *ctx.tx).await
        .map_err(|e|match e.as_database_error(){Some(d) if d.is_foreign_key_violation()=>Problem::Missing,Some(d) if d.is_check_violation()=>Problem::InvalidDetail("The item breaks the knowledge rules."),_=>e.into()})
}
async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    record(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn record(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "knowledge.write").await?;
    let key = uuid_param("companyId", key)?;
    let mut body = fields::write_fields(&req, true)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &body,
    )?;
    if let Some((status, dto)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, write::versioned(dto)).into_response());
    }
    ensure_company(&mut ctx.tx, &key).await?;
    let lookup = match body["scopeType"].as_str() {
        Some("company") => None,
        Some("project") => {
            Some("SELECT 1 FROM projects WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
        }
        Some("agent") => {
            Some("SELECT 1 FROM agents WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
        }
        Some("application") => {
            Some("SELECT 1 FROM applications WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
        }
        _ => return Err(Problem::Internal),
    };
    if let Some(sql) = lookup {
        sqlx::query(sql)
            .bind(body["scopeId"].as_str())
            .bind(&key)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    } else {
        body["scopeId"] = json!(key);
    }
    let now = Utc::now().timestamp_millis();
    let created = insert(&mut ctx, &key, &body, now, None).await?;
    audit(&mut ctx,id,&created,"knowledge.created","KnowledgeItemCreated",json!({"companyId":key,"kind":body["kind"],"title":body["title"],"classification":body["classification"]}),
        json!({"knowledgeItemId":created,"companyId":key,"kind":body["kind"]})).await?;
    let dto = item(&mut ctx, &created, now).await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, write::versioned(dto)).into_response())
}
