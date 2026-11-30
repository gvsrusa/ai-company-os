use super::*;
use crate::resources::valid_dto_uuid;

pub(super) async fn apply(
    ctx: &mut TenantScope,
    id: &RequestId,
    request: &str,
    company: &str,
    action: &str,
    t: &Value,
) -> Result<Effect, Problem> {
    match action {
        "architecture.reuse" => {
            let key = uuid(t, "reuseProposalId")?;
            if t.as_object().map(|m| m.len()) != Some(4)
                || !valid_dto_uuid(text(t, "proposedOwnerProjectId")?)
                || !input::content_digest(text(t, "rationaleSha256")?)
            {
                return Err(Problem::Internal);
            }
            let approved = ids(t, "requestIds", 2)?;
            let row=sqlx::query("SELECT status,proposed_owner_project_id::text,rationale FROM reuse_proposals WHERE id=$1::text::uuid AND company_id=$2::text::uuid FOR UPDATE").bind(key).bind(company).fetch_optional(&mut *ctx.tx).await?;
            let Some(row) = row else {
                return Ok(Effect::failed("The reuse proposal no longer exists."));
            };
            let status: &str = row.try_get("status")?;
            if status != "proposed" {
                return Ok(Effect::failed(format!(
                    "The reuse proposal is already {status}."
                )));
            }
            let live:Vec<String>=sqlx::query_scalar("SELECT request_id::text FROM reuse_proposal_requests WHERE proposal_id=$1::text::uuid ORDER BY request_id").bind(key).fetch_all(&mut *ctx.tx).await?;
            if row.try_get::<&str, _>("proposed_owner_project_id")?
                != text(t, "proposedOwnerProjectId")?
                || aicos_workspace::revision(row.try_get::<&str, _>("rationale")?.as_bytes())
                    != text(t, "rationaleSha256")?
                || live != approved
            {
                return Ok(Effect::failed("The reuse proposal changed after approval."));
            }
            sqlx::query("UPDATE reuse_proposals SET status='accepted', accepted_at=date_trunc('milliseconds',clock_timestamp()), approval_request_id=$2::text::uuid WHERE id=$1::text::uuid")
                .bind(key).bind(request).execute(&mut *ctx.tx).await?;
            Ok(Effect::recorded(
                "platform:reuse-proposal",
                None,
                json!({"reuseProposalId":key,"status":"accepted","proposedOwnerProjectId":t["proposedOwnerProjectId"],"requests":live.len()}),
            ))
        }
        "contract.retire_exception" => {
            let key = uuid(t, "interfaceVersionId")?;
            if t.as_object().map(|m| m.len()) != Some(2) {
                return Err(Problem::Internal);
            }
            let approved = ids(t, "unmigratedConsumerApplicationIds", 1)?;
            let lifecycle:Option<String>=sqlx::query_scalar("SELECT lifecycle FROM interface_versions WHERE id=$1::text::uuid AND company_id=$2::text::uuid FOR UPDATE").bind(key).bind(company).fetch_optional(&mut *ctx.tx).await?;
            if lifecycle.as_deref() != Some("deprecated") {
                return Ok(Effect::failed(format!(
                    "The version is {}; the exception applies to a deprecated version only.",
                    lifecycle.as_deref().unwrap_or("gone")
                )));
            }
            let live: Vec<String> = sqlx::query_scalar(concat!(
                "SELECT consumer_application_id::text FROM (",
                include_str!("../../lifecycle/remaining.sql"),
                ") s ORDER BY consumer_application_id"
            ))
            .bind(key)
            .fetch_all(&mut *ctx.tx)
            .await?;
            if live != approved {
                return Ok(Effect::failed(
                    "The consumers that have not migrated changed after approval. Request a new exception for the current list.",
                ));
            }
            let count=sqlx::query("UPDATE consumer_migrations SET status='exception',exception_approval_id=$2::text::uuid,status_reason='Retirement exception approved' WHERE interface_version_id=$1::text::uuid AND status IN ('pending','in_progress')").bind(key).bind(request).execute(&mut *ctx.tx).await?.rows_affected();
            Ok(Effect::recorded(
                "platform:contract-retire-exception",
                None,
                json!({"interfaceVersionId":key,"unmigratedConsumerApplicationIds":approved,"migrationsMarked":count}),
            ))
        }
        "change.implement" => {
            let key = uuid(t, "changeRecordId")?;
            let task = uuid(t, "taskId")?;
            if t.as_object().map(|m| m.len()) != Some(4)
                || t["risk"] != "high"
                || !input::content_digest(text(t, "contentSha256")?)
            {
                return Err(Problem::Internal);
            }
            let row=sqlx::query("SELECT status,risk,task_id::text,summary,rollback_plan,verification_plan FROM change_records WHERE id=$1::text::uuid AND company_id=$2::text::uuid FOR UPDATE").bind(key).bind(company).fetch_optional(&mut *ctx.tx).await?;
            let Some(row) = row else {
                return Ok(Effect::failed("The change record no longer exists."));
            };
            let status: &str = row.try_get("status")?;
            if status != "draft" {
                return Ok(Effect::failed(format!(
                    "The change record is already {status}."
                )));
            }
            if row.try_get::<&str, _>("task_id")? != task
                || super::super::raise::change_hash(&row)? != text(t, "contentSha256")?
            {
                return Ok(Effect::failed("The change record changed after approval."));
            }
            let version:i32=sqlx::query_scalar("UPDATE change_records SET status='approved',approval_request_id=$2::text::uuid,approved_by=$3::text::uuid, approved_at=date_trunc('milliseconds',clock_timestamp()) WHERE id=$1::text::uuid RETURNING version").bind(key).bind(request).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
            Change{tenant:&ctx.tenant,user:&ctx.user,id,key,kind:"change_record",version}.record(&mut ctx.tx,"change_record.approved","ChangeRecordApproved",json!({"taskId":task,"risk":row.try_get::<&str,_>("risk")?,"approvalRequestId":request}),json!({"id":key,"status":"approved","approvalRequestId":request})).await?;
            Ok(Effect::recorded(
                "platform:change-record",
                None,
                json!({"changeRecordId":key,"status":"approved","taskId":task}),
            ))
        }
        _ => Err(Problem::Internal),
    }
}
fn ids<'a>(t: &'a Value, field: &str, min: usize) -> Result<Vec<&'a str>, Problem> {
    let list = t[field]
        .as_array()
        .filter(|a| a.len() >= min)
        .ok_or(Problem::Internal)?;
    list.iter()
        .map(|v| {
            v.as_str()
                .filter(|s| valid_dto_uuid(s))
                .ok_or(Problem::Internal)
        })
        .collect()
}
