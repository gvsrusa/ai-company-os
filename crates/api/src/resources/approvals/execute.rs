use super::*;
use crate::resources::TenantScope;
use chrono::{DateTime, SecondsFormat, Utc};
use sqlx::{Row, postgres::PgRow};
mod integrations;
mod merge;
mod portfolio;

pub(in crate::resources) enum Effect {
    Failed(Problem),
    Executed {
        result: Value,
        origin: String,
        uri: Option<String>,
        summary: Value,
    },
}
impl Effect {
    pub(in crate::resources) fn failed(detail: impl Into<String>) -> Self {
        Self::Failed(Problem::LifecycleConflict(detail.into()))
    }
    pub(in crate::resources) fn recorded(
        origin: impl Into<String>,
        uri: Option<String>,
        result: Value,
    ) -> Self {
        Self::Executed {
            origin: origin.into(),
            uri,
            summary: result.clone(),
            result,
        }
    }
}
pub(super) async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let ctx = scope(&app, &headers, None, "approval.decide").await?;
        let key = uuid_param("requestId", &key)?;
        let expected = write::expected(&headers)?;
        execute(&app, ctx, &id, &key, expected).await
    }
    .await;
    result
        .map(write::versioned)
        .unwrap_or_else(|p| p.response(&id))
}
async fn voters(
    ctx: &mut TenantScope,
    key: &str,
    version: i32,
    eligible: &[&str],
) -> Result<Vec<String>, Problem> {
    Ok(sqlx::query_scalar("SELECT DISTINCT d.actor_id::text FROM approval_decisions d JOIN memberships m ON m.tenant_id=d.tenant_id AND m.user_id=d.actor_id
        WHERE d.request_id=$1::text::uuid AND d.policy_version=$2 AND d.decision='approved' AND m.state='active' AND m.role=ANY($3) ORDER BY 1")
        .bind(key).bind(version).bind(eligible).fetch_all(&mut *ctx.tx).await?)
}
fn extend(base: &mut Value, fields: &Value) -> Result<(), Problem> {
    base.as_object_mut()
        .ok_or(Problem::Internal)?
        .extend(fields.as_object().ok_or(Problem::Internal)?.clone());
    Ok(())
}
pub(in crate::resources) async fn execute(
    app: &App,
    mut ctx: TenantScope,
    id: &RequestId,
    key: &str,
    expected: i64,
) -> Result<Value, Problem> {
    let row = decision::locked(&mut ctx, key).await?;
    let role: &str = row.try_get("approver_role")?;
    let eligible = decision::roles(role);
    if !eligible.contains(&ctx.role.as_str()) && !row.try_get::<bool, _>("requester")? {
        return Err(Problem::ForbiddenMessage(format!(
            "Only an {role} or higher, or the person who asked, can execute this."
        )));
    }
    let status: &str = row.try_get("status")?;
    if status != "executed" {
        if i64::from(row.try_get::<i32, _>("version")?) != expected {
            return Err(Problem::PreconditionFailed(
                "If-Match does not match the current version.",
                None,
            ));
        }
        if status != "approved" {
            return Err(Problem::LifecycleConflict(format!(
                "This request is {status}; only an approved request can be executed."
            )));
        }
        let deadline: DateTime<Utc> = row.try_get("expires_at")?;
        if deadline.timestamp_millis() <= Utc::now().timestamp_millis() {
            let error = decision::expire(
                &mut ctx,
                id,
                key,
                &deadline.to_rfc3339_opts(SecondsFormat::Millis, true),
            )
            .await?;
            ctx.tx.commit().await?;
            return Err(error);
        }
        let company: &str = row.try_get("company_id")?;
        // ADR-0194/0198: an action an agent asked for does not execute while its company is paused.
        let agent_originated: bool = sqlx::query_scalar(
            "SELECT run_id IS NOT NULL FROM approval_requests WHERE id=$1::text::uuid",
        )
        .bind(key)
        .fetch_one(&mut *ctx.tx)
        .await?;
        if agent_originated {
            crate::resources::company_admission::require_open(&mut ctx.tx, company).await?;
        }
        let action: &str = row.try_get("action")?;
        let version: i32 = row.try_get("policy_version")?;
        let required: i32 = row.try_get("required_approvals")?;
        let policy = policies::views(&mut ctx.tx, company, &[action])
            .await?
            .pop()
            .ok_or(Problem::Internal)?;
        if policy["version"] != version
            || policy["approverRole"] != role
            || policy["requiredApprovals"] != required
        {
            decision::rebaseline(&mut ctx, id, key, &row, &policy).await?;
            ctx.tx.commit().await?;
            return Err(Problem::LifecycleConflict(format!(
                "The approval policy changed after approval (version {version} → {}); the request needs approval again.",
                policy["version"]
            )));
        }
        let approvers = voters(&mut ctx, key, version, eligible).await?;
        if approvers.len() < required as usize {
            return Err(Problem::ResourceConflict(
                "This request does not have the approvals its policy requires.",
            ));
        }
        let target: Value =
            serde_json::from_str(row.try_get("target")?).map_err(|_| Problem::Internal)?;
        let effect =
            if aicos_workspace::revision(aicos_js_json::stringify::canonical(&target).as_bytes())
                != row.try_get::<&str, _>("target_digest")?
            {
                Effect::failed("The stored target does not match its approved digest.")
            } else {
                match action {
                    "architecture.reuse" | "contract.retire_exception" | "change.implement" => {
                        portfolio::apply(&mut ctx, id, key, company, action, &target).await?
                    }
                    "http.write" | "mcp.call" | "data.export" => {
                        integrations::apply(app, &mut ctx, company, action, &target).await?
                    }
                    "pull_request.merge" => {
                        merge::apply(app, &mut ctx, id, company, &approvers, &target).await?
                    }
                    "deployment.promote" => {
                        crate::resources::releases::execute_promotion(
                            app, &mut ctx, id, key, company, &target,
                        )
                        .await?
                    }
                    _ => Effect::failed(format!("No executor is registered for {action}.")),
                }
            };
        match effect {
            Effect::Failed(problem) => {
                let (_, _, message) = problem.description();
                sqlx::query("UPDATE approval_requests SET status='failed',executed_by=$2::text::uuid,executed_at=date_trunc('milliseconds',clock_timestamp()),error=$3 WHERE id=$1::text::uuid")
                    .bind(key).bind(&ctx.user).bind(message).execute(&mut *ctx.tx).await?;
                create::record(&mut ctx,id,key,"approval_request.failed","ApprovalExecutionFailed",json!({"action":action,"error":message,"originCorrelationId":row.try_get::<Option<&str>,_>("correlation_id")?})).await?;
                ctx.tx.commit().await?;
                return Err(problem);
            }
            Effect::Executed {
                result,
                origin,
                uri,
                summary,
            } => {
                let approvers = voters(&mut ctx, key, version, eligible).await?;
                let mut metadata = json!({"action":action,"policyVersion":version,"approvers":approvers,"executedBy":ctx.user,"correlationId":row.try_get::<Option<&str>,_>("correlation_id")?,"executionCorrelationId":id.0});
                extend(&mut metadata, &summary)?;
                record_success(
                    &mut ctx,
                    id,
                    &row,
                    result,
                    &origin,
                    uri.as_deref(),
                    metadata,
                )
                .await?;
            }
        }
    }
    let dto = load(&mut ctx, None, Some(key), None, Some(1), false)
        .await?
        .pop()
        .ok_or(Problem::Internal)?;
    ctx.tx.commit().await?;
    Ok(dto)
}
async fn record_success(
    ctx: &mut TenantScope,
    id: &RequestId,
    row: &PgRow,
    mut result: Value,
    origin: &str,
    uri: Option<&str>,
    summary: Value,
) -> Result<(), Problem> {
    let key: &str = row.try_get("id")?;
    let digest: &str = row.try_get("target_digest")?;
    let evidence:String=sqlx::query_scalar("INSERT INTO evidence_records(tenant_id,company_id,subject_type,subject_id,evidence_type,origin,artifact_uri,content_sha256,summary,verifier_id)
        VALUES($1::text::uuid,$2::text::uuid,'approval_request',$3::text::uuid,'approval',$4,$5,$6,$7::text::jsonb,$8::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(row.try_get::<&str,_>("company_id")?).bind(key).bind(origin).bind(uri).bind(digest).bind(summary.to_string()).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
    let mut metadata = json!({"action":row.try_get::<&str,_>("action")?,"targetDigest":digest,"evidenceId":evidence,"originCorrelationId":row.try_get::<Option<&str>,_>("correlation_id")?});
    extend(&mut metadata, &result)?;
    result["evidenceId"] = json!(evidence);
    sqlx::query("UPDATE approval_requests SET status='executed',executed_by=$2::text::uuid,executed_at=date_trunc('milliseconds',clock_timestamp()),execution_result=$3::text::jsonb WHERE id=$1::text::uuid")
        .bind(key).bind(&ctx.user).bind(result.to_string()).execute(&mut *ctx.tx).await?;
    create::record(
        ctx,
        id,
        key,
        "approval_request.executed",
        "ApprovalExecuted",
        metadata,
    )
    .await
}

fn text<'a>(t: &'a Value, field: &str) -> Result<&'a str, Problem> {
    t[field].as_str().ok_or(Problem::Internal)
}
fn uuid<'a>(t: &'a Value, field: &str) -> Result<&'a str, Problem> {
    let value = text(t, field)?;
    if !crate::resources::valid_dto_uuid(value) {
        return Err(Problem::Internal);
    }
    Ok(value)
}
