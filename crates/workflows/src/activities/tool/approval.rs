use super::super::workspace::s;
use super::{Output, ToolError, ToolResult, Tx, checks, evidence};
use aicos_api_core::envelope::WorkEnvelope;
use serde_json::{Value, json};

async fn audit(
    tx: &mut Tx,
    scope: &WorkEnvelope,
    actor: &str,
    action: &str,
    id: &str,
    correlation: &str,
    metadata: &Value,
) -> ToolResult<()> {
    sqlx::query("INSERT INTO audit_events(tenant_id,actor_type,actor_id,action,resource_type,resource_id,correlation_id,event_metadata) VALUES($1::text::uuid,'agent',$2::text::uuid,$3,'approval_request',$4::text::uuid,$5::text::uuid,$6)")
        .bind(&scope.tenant_id).bind(actor).bind(action).bind(id).bind(correlation).bind(metadata).execute(&mut **tx).await?;
    Ok(())
}
pub(super) async fn request(
    tx: &mut Tx,
    scope: &WorkEnvelope,
    run: &Value,
    action: &str,
    target: &Value,
    reason: &str,
) -> ToolResult<Value> {
    let encoded = aicos_js_json::stringify::canonical(target);
    if encoded.len() > 4096 {
        return Err(ToolError::input(
            "the request is too large to be approved (over 4096 bytes)",
        ));
    }
    let digest = aicos_workspace::revision(encoded.as_bytes());
    let actor = s(run, "agent_id");
    let company = s(run, "company_id");
    let correlation = run["correlation_id"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let expired:Vec<(String,String)>=sqlx::query_as(r#"UPDATE approval_requests SET status='expired' WHERE company_id=$1::text::uuid AND action=$2 AND target_digest=$3 AND status IN ('pending','approved') AND expires_at<=now() RETURNING id::text,to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#).bind(company).bind(action).bind(&digest).fetch_all(&mut **tx).await?;
    for (id, at) in expired {
        audit(tx,scope,actor,"approval_request.expired",&id,&correlation,&json!({"expiresAt":at,"closedBy":"new request for the same target","runId":scope.run_id})).await?
    }
    let row:Option<(String,i32,String)>=sqlx::query_as(r#"INSERT INTO approval_requests (tenant_id,company_id,action,target,target_digest,requested_by_type,requested_by_id,run_id,reason,policy_version,required_approvals,approver_role,expires_at)
        SELECT $1::text::uuid,$2::text::uuid,$3,$4,$5,'agent',$6::text::uuid,$7::text::uuid,$8,coalesce(p.version,0),coalesce(p.required_approvals,1),coalesce(p.approver_role,'admin'),now()+make_interval(hours=>coalesce(p.expires_after_hours,72)) FROM (SELECT 1) a LEFT JOIN approval_policies p ON p.company_id=$2::text::uuid AND p.action=$3
        ON CONFLICT(tenant_id,action,target_digest) WHERE status IN ('pending','approved') DO NOTHING RETURNING id::text,required_approvals::int,to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#)
        .bind(&scope.tenant_id).bind(company).bind(action).bind(target).bind(&digest).bind(actor).bind(&scope.run_id).bind(reason).fetch_optional(&mut **tx).await?;
    let mut meta = json!({"action":action,"targetDigest":digest,"runId":scope.run_id});
    let duplicate = match action {
        "pull_request.merge" => {
            meta["pullRequestId"] = target["pullRequestId"].clone();
            format!(
                "an approval request to merge pull request #{} at {} is already open",
                target["number"],
                s(target, "headSha").chars().take(12).collect::<String>()
            )
        }
        "http.write" => {
            meta["connectionId"] = target["connectionId"].clone();
            format!(
                "an approval request for {} {} with this body is already open",
                s(target, "method"),
                s(target, "path")
            )
        }
        "mcp.call" => {
            meta["connectionId"] = target["connectionId"].clone();
            meta["tool"] = target["tool"].clone();
            format!(
                "an approval request to call {} with these arguments is already open",
                s(target, "tool")
            )
        }
        _ => return Err(ToolError::fatal("unknown approval action")),
    };
    let (id, count, at) = row.ok_or_else(|| ToolError::input(duplicate))?;
    audit(
        tx,
        scope,
        actor,
        "approval_request.created",
        &id,
        &correlation,
        &meta,
    )
    .await?;
    let payload = json!({"id":id,"action":action,"targetDigest":digest,"runId":scope.run_id,"correlationId":correlation});
    sqlx::query("INSERT INTO outbox_events(tenant_id,event_type,aggregate_type,aggregate_id,aggregate_version,payload) VALUES($1::text::uuid,'ApprovalRequested','approval_request',$2::text::uuid,1,$3)").bind(&scope.tenant_id).bind(&id).bind(payload).execute(&mut **tx).await?;
    Ok(json!({"approvalId":id,"targetDigest":digest,"requiredApprovals":count,"expiresAt":at}))
}
pub(super) async fn merge(
    tx: &mut Tx,
    scope: &WorkEnvelope,
    run: &Value,
    args: &Value,
) -> ToolResult<Output> {
    let number = args["pullRequestNumber"]
        .as_i64()
        .filter(|n| *n > 0)
        .ok_or_else(|| ToolError::input("pullRequestNumber must be a positive integer"))?;
    let reason = s(args, "reason").trim();
    if !(1..=2000).contains(&reason.encode_utf16().count()) {
        return Err(ToolError::input("reason must be 1-2000 characters"));
    }
    let row:Option<(Value,String)>=sqlx::query_as("SELECT jsonb_build_object('pullRequestId',p.id,'repositoryId',r.id,'owner',r.owner_name,'repo',r.repo_name,'number',p.number,'headSha',p.head_sha,'baseBranch',p.base_branch),p.state FROM pull_requests p JOIN repositories r ON r.id=p.repository_id JOIN tasks t ON t.id=p.task_id AND t.repository_id=p.repository_id WHERE p.task_id=$1::text::uuid AND p.number=$2")
        .bind(s(run,"task_id")).bind(number).fetch_optional(&mut **tx).await?;
    let (mut target, status) =
        row.ok_or_else(|| ToolError::input(format!("this task has no pull request #{number}")))?;
    if status != "open" {
        return Err(ToolError::input(format!(
            "pull request #{number} is {status}"
        )));
    }
    if let Some(bound) = evidence::binding(tx, &target).await? {
        target["contractEvidence"] = bound
    }
    if let Some(bound) = checks::binding(tx, &target).await? {
        target["requiredChecks"] = bound
    }
    let mode:Option<Value>=sqlx::query_scalar("SELECT jsonb_build_object('mode',mode,'version',version) FROM repository_merge_modes WHERE repository_id=$1::text::uuid AND version>0").bind(s(&target,"repositoryId")).fetch_optional(&mut **tx).await?;
    if let Some(mode) = mode {
        target["mergeMode"] = mode
    }
    let row = request(tx, scope, run, "pull_request.merge", &target, reason).await?;
    Ok(Output::event(
        json!({"status":"approval pending","approvalRequestId":row["approvalId"],"pullRequest":{"number":number,"headSha":target["headSha"]},"requiredApprovals":row["requiredApprovals"],"expiresAt":row["expiresAt"],"note":"Nothing was merged. People decide and execute the merge; continue with your task."}),
        json!({"approvalRequestId":row["approvalId"],"targetDigest":row["targetDigest"]}),
    ))
}
