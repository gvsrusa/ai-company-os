use super::*;

pub(super) async fn target(
    ctx: &mut TenantScope,
    company: &str,
    action: &str,
    key: &str,
) -> Result<Value, Problem> {
    match action {
        "architecture.reuse" => {
            let row=sqlx::query("SELECT id::text,status,proposed_by::text,proposed_owner_project_id::text,rationale,ARRAY(SELECT request_id::text FROM reuse_proposal_requests WHERE proposal_id=p.id ORDER BY request_id) AS requests FROM reuse_proposals p WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
                .bind(key).bind(company).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
            let status: &str = row.try_get("status")?;
            if status != "proposed" {
                return Err(Problem::LifecycleConflict(format!(
                    "This reuse proposal is already {status}."
                )));
            }
            if row.try_get::<&str, _>("proposed_by")? != ctx.user {
                return Err(Problem::ForbiddenDetail(
                    "Only the person who proposed the reuse asks for its approval.",
                ));
            }
            Ok(
                json!({"reuseProposalId":row.try_get::<&str,_>("id")?,"proposedOwnerProjectId":row.try_get::<&str,_>("proposed_owner_project_id")?,
                "requestIds":row.try_get::<Vec<String>,_>("requests")?,"rationaleSha256":aicos_workspace::revision(row.try_get::<&str,_>("rationale")?.as_bytes())}),
            )
        }
        "contract.retire_exception" => {
            let (id,lifecycle):(String,String)=sqlx::query_as("SELECT id::text,lifecycle FROM interface_versions WHERE id=$1::text::uuid AND company_id=$2::text::uuid").bind(key).bind(company).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
            if lifecycle != "deprecated" {
                return Err(Problem::LifecycleConflict(format!(
                    "Only a deprecated version can get a retirement exception (this one is {lifecycle})."
                )));
            }
            let consumers: Vec<String> = sqlx::query_scalar(concat!(
                "SELECT consumer_application_id::text FROM (",
                include_str!("../../lifecycle/remaining.sql"),
                ") s ORDER BY consumer_application_id"
            ))
            .bind(&id)
            .fetch_all(&mut *ctx.tx)
            .await?;
            if consumers.is_empty() {
                return Err(Problem::ResourceConflict(
                    "Every consumer has migrated; retire the version without an exception.",
                ));
            }
            Ok(json!({"interfaceVersionId":id,"unmigratedConsumerApplicationIds":consumers}))
        }
        "change.implement" => {
            let r=sqlx::query("SELECT id::text,task_id::text,risk,status,summary,rollback_plan,verification_plan FROM change_records WHERE id=$1::text::uuid AND company_id=$2::text::uuid").bind(key).bind(company).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
            let risk: &str = r.try_get("risk")?;
            let status: &str = r.try_get("status")?;
            if risk != "high" {
                return Err(Problem::LifecycleConflict(format!(
                    "A {risk}-risk change is approved directly on the change record, not by request."
                )));
            }
            if status != "draft" {
                return Err(Problem::LifecycleConflict(format!(
                    "This change record is already {status}."
                )));
            }
            Ok(
                json!({"changeRecordId":r.try_get::<&str,_>("id")?,"taskId":r.try_get::<&str,_>("task_id")?,"risk":risk,"contentSha256":change_hash(&r)?}),
            )
        }
        _ => Err(Problem::Internal),
    }
}

pub(in crate::resources::approvals) fn change_hash(
    row: &sqlx::postgres::PgRow,
) -> Result<String, Problem> {
    let mut bytes = vec![];
    for field in ["task_id", "summary", "rollback_plan", "verification_plan"] {
        bytes.extend_from_slice(row.try_get::<&str, _>(field)?.as_bytes());
        bytes.push(0);
    }
    Ok(aicos_workspace::revision(&bytes))
}
