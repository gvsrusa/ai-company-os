use super::*;
pub(super) async fn collect(ctx: &mut TenantScope, q: &mut Queue<'_>) -> Result<(), Problem> {
    if !q.want("knowledge_correction") || !aicos_authz::can(&ctx.role, "task.write") {
        return Ok(());
    }
    for r in q.rows(ctx, include_str!("corrections.sql")).await? {
        let n = r["outstanding"].as_i64().ok_or(Problem::Internal)?;
        let corrected = if r["kind"] == "invalidated" {
            "invalidated"
        } else if r["head_invalidated"] == true {
            "superseded, and its latest version invalidated"
        } else {
            "superseded"
        };
        let (count, their, them) = if n == 1 {
            ("One accepted task".into(), "its", "it")
        } else {
            (format!("{n} accepted tasks"), "their", "them")
        };
        let detail = format!(
            "{count} received this version in {their} reviewed run before it was {corrected}, and nobody has reviewed {them} for this correction. Record \"no change needed\" or create a follow-up task."
        );
        let mut dest = link("knowledge", &r["id"], None, Some("accepted_work"));
        dest["companyId"] = r["company_id"].clone();
        if let Some(project) = q.filter.project {
            dest["projectId"] = json!(project);
        }
        let mut v = item(
            "knowledge_correction",
            record("knowledge_item", &r["id"], &r["title"]),
            detail,
            role("member"),
            &date(&r["since"])?,
            dest,
        );
        v["knowledgeCorrection"] = json!({"correction":r["kind"],"currentId":r["head_id"],"currentInvalidated":r["head_invalidated"],
            "correctedAt":date(&r["corrected_at"])?,"outstanding":n});
        q.add_row(v, &r)?;
    }
    Ok(())
}
