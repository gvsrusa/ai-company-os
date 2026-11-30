use super::*;
pub(super) async fn collect(ctx: &mut TenantScope, q: &mut Queue<'_>) -> Result<(), Problem> {
    if !aicos_authz::can(&ctx.role, "task.write")
        || (!q.want("plan_ready") && !q.want("plan_failed"))
    {
        return Ok(());
    }
    for r in q.rows(ctx, include_str!("plans.sql")).await? {
        let ready = r["status"] == "ready";
        let kind = if ready { "plan_ready" } else { "plan_failed" };
        let acts = r["state"] == "active"
            && r["role"]
                .as_str()
                .is_some_and(|s| aicos_authz::can(s, "task.write"));
        if !q.want(kind)
            || (acts && r["holder"] != ctx.user)
            || (!acts && !matches!(ctx.role.as_str(), "owner" | "admin"))
        {
            continue;
        }
        let project = text(&r, "project_name")?;
        let planner = text(&r, "planner_name")?;
        let mut detail = if !ready {
            let reason = clip(
                r["failure_reason"]
                    .as_str()
                    .unwrap_or("no reason was recorded."),
                400,
            );
            format!(
                "{planner} could not generate the plan for {project}: {reason} Generate it again, or dismiss this item."
            )
        } else if r["objective_now"] != r["served"] {
            format!(
                "The objective changed since this plan was drafted (v{}, now v{}). Review the objective changes on the plan to keep its edits, or draft a new plan from the current objective, or dismiss this item.",
                r["served"], r["objective_now"]
            )
        } else if r["linked_objective"] != r["objective_id"] {
            format!(
                "{project} is no longer linked to this objective, so this plan cannot be applied. Dismiss it, or draft a plan for a linked project."
            )
        } else {
            let n = r["selected"].as_i64().ok_or(Problem::Internal)?;
            format!(
                "{planner} proposed a plan for {project} with {n} {} included. Review it, then apply it to create them as proposed tasks; nothing starts until you do.",
                if n == 1 { "task" } else { "tasks" }
            )
        };
        let assigned = !r["assigned_by"].is_null();
        if acts && assigned {
            let by = if r["assigned_by"] == ctx.user {
                "You"
            } else {
                r["display_name"].as_str().unwrap_or("A teammate")
            };
            detail.push_str(&format!(" {by} handed its review to you."));
        } else if !acts {
            detail.push_str(if assigned{" The teammate it was handed to can no longer apply plans here, so it falls to admins and owners."}else if ready{" The person who drafted it can no longer apply plans here, so it falls to admins and owners."}else{" The person who drafted it can no longer plan here, so it falls to admins and owners."});
        }
        let mut dest = link("objective", &r["objective_id"], None, Some("plan"));
        dest["draftId"] = r["id"].clone();
        let title = json!(format!("Task plan for {}", text(&r, "objective_title")?));
        let mut v = item(
            kind,
            record("plan_draft", &r["id"], &title),
            detail,
            if acts { you() } else { role("admin") },
            &date(&r["since"])?,
            dest,
        );
        v["dismissVersion"] = r["version"].clone();
        if ready {
            v["dismissRevision"] = r["revision"].clone();
        }
        q.add_row(v, &r)?;
    }
    Ok(())
}
