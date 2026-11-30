use super::*;
use crate::resources::TenantScope;

pub(super) async fn record(
    ctx: &mut TenantScope,
    id: &RequestId,
    request: &str,
    action: &str,
    event: &str,
    metadata: Value,
) -> Result<(), Problem> {
    let mut payload = metadata.clone();
    payload["id"] = json!(request);
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: request,
        kind: "approval_request",
        version: 1,
    }
    .record(&mut ctx.tx, action, event, metadata, payload)
    .await
}

/// The database trigger binds the new request to the current policy and sets its deadline.
pub(in crate::resources) async fn create(
    ctx: &mut TenantScope,
    id: &RequestId,
    company: &str,
    action: &str,
    target: &Value,
    reason: &str,
) -> Result<String, Problem> {
    with_evidence(ctx, id, company, action, target, reason, &[]).await
}
pub(super) async fn with_evidence(
    ctx: &mut TenantScope,
    id: &RequestId,
    company: &str,
    action: &str,
    target: &Value,
    reason: &str,
    evidence: &[String],
) -> Result<String, Problem> {
    let digest = aicos_workspace::revision(aicos_js_json::stringify::canonical(target).as_bytes());
    let expired: Vec<(String,String)> = sqlx::query_as(
        "UPDATE approval_requests SET status='expired'
         WHERE action=$1 AND target_digest=$2 AND status IN ('pending','approved')
           AND expires_at<=date_trunc('milliseconds',clock_timestamp())
         RETURNING id::text,to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
    ).bind(action).bind(&digest).fetch_all(&mut *ctx.tx).await?;
    for (expired_id, deadline) in expired {
        record(
            ctx,
            id,
            &expired_id,
            "approval_request.expired",
            "ApprovalExpired",
            json!({"expiresAt":deadline,"closedBy":"new request for the same target"}),
        )
        .await?;
    }
    let (request,version): (String,i32) = sqlx::query_as(
        "INSERT INTO approval_requests
         (tenant_id,company_id,action,target,target_digest,requested_by_type,requested_by_id,correlation_id,reason,evidence_ids)
         VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::jsonb,$5,'human',$6::text::uuid,$7::text::uuid,$8,$9::text[]::uuid[])
         RETURNING id::text,policy_version"
    ).bind(&ctx.tenant).bind(company).bind(action).bind(target.to_string()).bind(&digest)
        .bind(&ctx.user).bind(&id.0).bind(reason).bind(evidence).fetch_one(&mut *ctx.tx).await
        .map_err(|e| if e.as_database_error().is_some_and(|d| d.is_unique_violation()) {
            Problem::ResourceConflict("An approval request for this exact target is already open.")
        } else {e.into()})?;
    record(
        ctx,
        id,
        &request,
        "approval_request.created",
        "ApprovalRequested",
        json!({"action":action,"targetDigest":digest,"policyVersion":version}),
    )
    .await?;
    Ok(request)
}
