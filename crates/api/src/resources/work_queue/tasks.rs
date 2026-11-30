use super::*;
use crate::resources::project_insights;
use std::collections::HashSet;
mod rework;

fn task_item(
    kind: &str,
    r: &Value,
    detail: String,
    actor: Value,
    since: Value,
    anchor: Option<&str>,
) -> Value {
    item(
        kind,
        record("task", &r["id"], &r["title"]),
        detail,
        actor,
        &since,
        link("task", &r["id"], None, anchor),
    )
}
fn admin(ctx: &TenantScope) -> bool {
    matches!(ctx.role.as_str(), "owner" | "admin")
}

pub(super) async fn collect(ctx: &mut TenantScope, q: &mut Queue<'_>) -> Result<(), Problem> {
    if !aicos_authz::can(&ctx.role, "task.review") {
        return Ok(());
    }
    if q.want("task_review") {
        for r in q
            .rows(
                ctx,
                concat!(
                    include_str!("task_reviews.sql"),
                    include_str!("../review_basis.sql"),
                    " AS basis)b WHERE t.state='in_review' AND b.basis IS NOT NULL"
                ),
            )
            .await?
        {
            let basis = text(&r, "basis")?;
            let detail = match basis {
                "named_reviewer" => "Agent work waits for your review; you are the named reviewer.",
                "sole_reviewer" => {
                    "Agent work waits for your review; nobody else here can review it."
                }
                _ => "Agent work waits for a human review; no reviewer is named.",
            };
            let mut v = task_item(
                "task_review",
                &r,
                detail.into(),
                if basis == "reviewer" {
                    role("member")
                } else {
                    you()
                },
                date(&r["updated_at"])?,
                None,
            );
            if ["answers", "needsAnotherTeammate"]
                .iter()
                .any(|k| r["questions"][k].as_array().is_some_and(|a| !a.is_empty()))
            {
                v["reviewQuestions"] = r["questions"].clone();
            }
            q.add_row(v, &r)?;
        }
    }
    for (kind, src) in [
        ("failed_run", include_str!("failed.sql")),
        ("blocked_task", include_str!("blocked.sql")),
    ] {
        if !q.want(kind) {
            continue;
        }
        for r in q.rows(ctx, src).await? {
            let why = project_insights::ineligibility(r["role"].as_str(), r["state"].as_str()).map(
                |(k, s)| {
                    if k == "service_principal" {
                        (
                            "not_a_member",
                            "is not a member of this organization".into(),
                        )
                    } else {
                        (k, s)
                    }
                },
            );
            if (why.is_some() && !admin(ctx)) || (why.is_none() && r["responsible"] != ctx.user) {
                continue;
            }
            let detail = if kind == "failed_run" {
                let reason = r["failure_reason"].as_str().filter(|s| !s.is_empty());
                if let Some((_, why)) = &why {
                    let what = reason
                        .map(|s| format!("A run failed: {}.", s.strip_suffix('.').unwrap_or(s)))
                        .unwrap_or_else(|| "The task failed.".into());
                    let who = if r["responsibility"] == "run_initiator" {
                        "started the run"
                    } else {
                        "created the task"
                    };
                    format!(
                        "{what} The person who {who} {why}, so it falls to admins and owners. Retry the task (move it to ready) or cancel it."
                    )
                } else if let Some(reason) = reason {
                    format!("The run you started failed: {reason}. Retry the task or cancel it.")
                } else {
                    "The task failed. Retry it (move it to ready) or cancel it.".into()
                }
            } else {
                let reason = text(&r, "reason")?;
                let routed = if let Some((_, why)) = &why {
                    let who = if r["responsibility"] == "blocker" {
                        "The person who blocked it"
                    } else if r["actor_type"] == "agent" {
                        "It was blocked by an AI employee, and the person who created it"
                    } else {
                        "It was blocked by the system, and the person who created it"
                    };
                    format!(" {who} {why}, so it falls to admins and owners.")
                } else {
                    String::new()
                };
                format!(
                    "Blocked: {reason}.{routed} Resolve the blocker and move the task back to ready."
                )
            };
            let mut v = task_item(
                kind,
                &r,
                detail,
                if why.is_some() { role("admin") } else { you() },
                date(&r["since"])?,
                None,
            );
            if let Some((reason, _)) = why {
                v["routedFrom"] =
                    json!({"userId":r["responsible"],"as":r["responsibility"],"reason":reason});
            }
            if kind == "failed_run" {
                v["runId"] = r["run_id"].clone();
            } else {
                v["transitionId"] = r["transition_id"].clone();
            }
            q.add_row(v, &r)?;
        }
    }
    if q.want("reviewer_unavailable") && admin(ctx) {
        for r in q.rows(ctx,"SELECT t.id,t.company_id,t.project_id,t.title,t.state,t.updated_at,m.role,m.state AS membership_state FROM tasks t LEFT JOIN memberships m ON m.tenant_id=t.tenant_id AND m.user_id=t.reviewer_user_id WHERE t.reviewer_user_id IS NOT NULL AND t.state NOT IN ('accepted','cancelled') AND (m.state IS DISTINCT FROM 'active' OR NOT(m.role=ANY($3::text[])))").await?{
            let Some((_,why))=project_insights::ineligibility(r["role"].as_str(),r["membership_state"].as_str()) else{continue};
            let detail=if r["state"]=="in_review"{format!("Agent work waits for a review nobody can decide: the named reviewer {why}. Reassign the review.")}else{format!("The named reviewer {why}, so this task's review could not be decided. Reassign the review.")};
            q.add_row(task_item("reviewer_unavailable",&r,detail,role("admin"),date(&r["updated_at"])?,Some("reviewer")),&r)?;
        }
    }
    if aicos_authz::can(&ctx.role, "run.start") {
        rework::collect(ctx, q).await?;
    }
    Ok(())
}
