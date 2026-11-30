//! Detect recurring capability needs and propose a shared provider.
mod candidates;
use super::*;
use crate::{
    idempotency::PostKey,
    tenants::{issue, type_name},
};
use axum::{Router, extract::Request, http::StatusCode, routing::get};
use std::collections::HashSet;

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/reuse-candidates",
            get(list_candidates),
        )
        .route(
            "/v1/companies/{company_id}/reuse-proposals",
            get(list_proposals).post(create),
        )
}

async fn proposals(
    tx: &mut Tx,
    company: &str,
    proposal: Option<&str>,
) -> Result<Vec<Value>, Problem> {
    sqlx::query_scalar::<_, String>(include_str!("portfolio/proposals.sql"))
        .bind(company)
        .bind(proposal)
        .fetch_all(&mut **tx)
        .await?
        .into_iter()
        .map(|s| serde_json::from_str(&s).map_err(|_| Problem::Internal))
        .collect()
}

async fn list_candidates(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key, true)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn list_proposals(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key, false)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn read(
    app: &App,
    headers: &HeaderMap,
    key: &str,
    candidates: bool,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "catalog.read").await?;
    let company = uuid_param("companyId", key)?;
    ensure_company(&mut ctx.tx, &company).await?;
    let dto = if candidates {
        candidates::list(&mut ctx.tx, &company).await?
    } else {
        json!({"items":proposals(&mut ctx.tx,&company,None).await?})
    };
    ctx.tx.commit().await?;
    Ok(Entity(dto).into_response())
}
fn uuid<'a>(field: &str, v: Option<&'a Value>, errors: &mut Vec<Value>) -> Option<&'a str> {
    let s = integration_input::string(field, v, errors);
    if s.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue(field, "Invalid UUID"));
    }
    s
}
fn fields(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let mut ids = vec![];
    if let Some(items) = obj.get("requestIds").and_then(Value::as_array) {
        for (i, item) in items.iter().enumerate() {
            if let Some(s) = uuid(&format!("requestIds.{i}"), Some(item), &mut errors) {
                ids.push(s);
            }
        }
        if items.len() < 2 {
            errors.push(issue(
                "requestIds",
                "Too small: expected array to have >=2 items",
            ));
        }
        if items.len() > 50 {
            errors.push(issue(
                "requestIds",
                "Too big: expected array to have <=50 items",
            ));
        }
        if ids.len() == items.len() && ids.iter().collect::<HashSet<_>>().len() != ids.len() {
            errors.push(issue("requestIds", "must not repeat a request"));
        }
    } else {
        errors.push(issue(
            "requestIds",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(obj.get("requestIds"))
            ),
        ));
    }
    let rationale = input::text(obj.get("rationale"), "rationale", 1, 5000, &mut errors);
    let owner = uuid(
        "proposedOwnerProjectId",
        obj.get("proposedOwnerProjectId"),
        &mut errors,
    );
    input::check_keys(
        obj,
        &["requestIds", "rationale", "proposedOwnerProjectId"],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(json!({"requestIds":ids,"rationale":rationale,"proposedOwnerProjectId":owner}))
}

async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    propose(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn propose(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let company = uuid_param("companyId", key)?;
    let body = fields(&req)?;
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
    ensure_company(&mut ctx.tx, &company).await?;
    let ids: Vec<String> =
        serde_json::from_value(body["requestIds"].clone()).map_err(|_| Problem::Internal)?;
    let requests: Vec<String> = sqlx::query_scalar("SELECT id::text FROM capability_requests WHERE company_id=$1::text::uuid AND id=ANY($2::text[]::uuid[]) ORDER BY id")
        .bind(&company).bind(&ids).fetch_all(&mut *ctx.tx).await?;
    if requests.len() != ids.len() {
        return Err(Problem::Missing);
    }
    let owner: String = sqlx::query_scalar(
        "SELECT id::text FROM projects WHERE company_id=$1::text::uuid AND id=$2::text::uuid",
    )
    .bind(&company)
    .bind(body["proposedOwnerProjectId"].as_str())
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let rationale = body["rationale"].as_str().ok_or(Problem::Internal)?;
    let proposal:String=sqlx::query_scalar("INSERT INTO reuse_proposals(tenant_id,company_id,rationale,proposed_owner_project_id,proposed_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,$5::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(&company).bind(rationale).bind(&owner).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
    sqlx::query(
        "INSERT INTO reuse_proposal_requests(tenant_id,company_id,proposal_id,request_id)
        SELECT $1::text::uuid,$2::text::uuid,$3::text::uuid,unnest($4::text[]::uuid[])",
    )
    .bind(&ctx.tenant)
    .bind(&company)
    .bind(&proposal)
    .bind(&requests)
    .execute(&mut *ctx.tx)
    .await?;

    // A new proposal has a unique approval target. PostgreSQL snapshots the live approval policy on insert.
    let target = json!({"reuseProposalId":proposal,"proposedOwnerProjectId":owner,"requestIds":requests,
        "rationaleSha256":aicos_workspace::revision(rationale.as_bytes())});
    let digest = aicos_workspace::revision(aicos_js_json::stringify::canonical(&target).as_bytes());
    let reason = String::from_utf16_lossy(&rationale.encode_utf16().take(2000).collect::<Vec<_>>());
    let (approval,policy_version):(String,i32)=sqlx::query_as("INSERT INTO approval_requests
        (tenant_id,company_id,action,target,target_digest,requested_by_type,requested_by_id,correlation_id,reason)
        VALUES ($1::text::uuid,$2::text::uuid,'architecture.reuse',$3::text::jsonb,$4,'human',$5::text::uuid,$6::text::uuid,$7)
        RETURNING id::text,policy_version")
        .bind(&ctx.tenant).bind(&company).bind(target.to_string()).bind(&digest).bind(&ctx.user).bind(&id.0).bind(reason)
        .fetch_one(&mut *ctx.tx).await?;
    let approval_change = change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &approval,
        kind: "approval_request",
        version: 1,
    };
    let metadata =
        json!({"action":"architecture.reuse","targetDigest":digest,"policyVersion":policy_version});
    let mut payload = metadata.clone();
    payload["id"] = json!(approval);
    approval_change
        .record(
            &mut ctx.tx,
            "approval_request.created",
            "ApprovalRequested",
            metadata,
            payload,
        )
        .await?;
    sqlx::query(
        "UPDATE reuse_proposals SET approval_request_id=$1::text::uuid WHERE id=$2::text::uuid",
    )
    .bind(&approval)
    .bind(&proposal)
    .execute(&mut *ctx.tx)
    .await?;
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &proposal,
        kind: "reuse_proposal",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "reuse_proposal.created",
        "ReuseProposed",
        json!({"requestIds":ids,"proposedOwnerProjectId":owner,"approvalRequestId":approval}),
        json!({"proposalId":proposal,"approvalRequestId":approval}),
    )
    .await?;
    let dto = proposals(&mut ctx.tx, &company, Some(&proposal))
        .await?
        .pop()
        .ok_or(Problem::Internal)?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, write::versioned(dto)).into_response())
}
