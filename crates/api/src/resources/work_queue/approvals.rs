use super::*;
pub(super) async fn collect(ctx: &mut TenantScope, q: &mut Queue<'_>) -> Result<(), Problem> {
    if !q.want("approval") {
        return Ok(());
    }
    let approvals = approval_center::center::items(ctx, q.filter.record).await?;
    let visible = approvals
        .iter()
        .filter(|a| a.dto["canDecide"] == true && a.dto["kind"] != "task_review")
        .collect::<Vec<_>>();
    if visible.is_empty() {
        return Ok(());
    }
    let app_ids = visible
        .iter()
        .filter_map(|a| a.dto["subject"]["applicationId"].as_str())
        .collect::<Vec<_>>();
    let owning=sqlx::query_as::<_,(String,String)>("SELECT id::text,owning_project_id::text FROM applications WHERE id IN (SELECT unnest($1::text[])::uuid)")
        .bind(app_ids).fetch_all(&mut *ctx.tx).await?.into_iter().collect::<HashMap<_,_>>();
    for entry in visible {
        let a = &entry.dto;
        let g = entry.gate.as_ref();
        let id = text(a, "id")?;
        let kind = text(a, "kind")?;
        let (resource, record_type, destination, tab, actor) = match kind {
            "change_proposal" => (
                "interface",
                "change_proposal",
                a["subject"]["interfaceId"].as_str(),
                Some("proposals"),
                "admin",
            ),
            "access_grant" => (
                "application",
                "access_grant",
                a["subject"]["applicationId"].as_str(),
                Some("access"),
                "admin",
            ),
            "gated_action" => (
                "approval_request",
                "approval_request",
                None,
                None,
                g.map(|x| x.0.as_str()).unwrap_or("admin"),
            ),
            _ => (
                "capability_request",
                "capability_request",
                None,
                None,
                if kind == "capability_verification" {
                    "member"
                } else {
                    "admin"
                },
            ),
        };
        let mut value = item(
            "approval",
            record(record_type, &a["id"], &a["title"]),
            text(a, "detail")?,
            role(actor),
            &a["requestedAt"],
            link(resource, &json!(destination.unwrap_or(id)), tab, None),
        );
        value["approvalKind"] = json!(kind);
        let project = if kind == "gated_action" {
            g.and_then(|x| x.1.as_deref())
        } else {
            a["subject"]["applicationId"]
                .as_str()
                .and_then(|id| owning.get(id))
                .map(String::as_str)
        };
        q.add(value, text(a, "companyId")?, project);
    }
    Ok(())
}
