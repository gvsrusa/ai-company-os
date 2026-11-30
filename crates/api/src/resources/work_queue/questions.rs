use super::*;
mod capability;

pub(super) async fn collect(ctx: &mut TenantScope, q: &mut Queue<'_>) -> Result<(), Problem> {
    capability::collect(ctx, q).await?;
    if ctx.role == "owner" && q.want("run_outcome_unknown") {
        for r in q.rows(ctx, include_str!("unknown.sql")).await? {
            let why = if r["workflow_status"] == "NOT_FOUND" {
                "the execution service has no history of its workflow"
            } else {
                "the execution service could not be reached"
            };
            let fenced = !r["cancel_requested_at"].is_null();
            let instruction = if fenced {
                "Its cancellation is committed, so nothing new can start. Review it and close it, or let the platform keep checking."
            } else {
                "The task stays running. Cancel the run first; once the cancellation is committed you can close it."
            };
            let mut v = item(
                "run_outcome_unknown",
                record("agent_run", &r["id"], &r["title"]),
                format!("Whether this run finished is not known: {why}. {instruction}"),
                role("owner"),
                &date(&r["since"])?,
                link("run", &r["id"], None, Some("outcome")),
            );
            v["runId"] = r["id"].clone();
            v["outcome"] = json!({"workflowStatus":r["workflow_status"],"unknownSince":date(&r["unknown_since"])?,
                "lastCheckedAt":date(&r["last_checked_at"])?,"checks":r["checks"],"checkRevision":r["revision"],
                "fenced":fenced,"cancelRequestedAt":date(&r["cancel_requested_at"])?});
            q.add_row(v, &r)?;
        }
    }
    if q.want("tracker_conflict") && aicos_authz::can(&ctx.role, "tracker.resolve") {
        for r in q.rows(ctx, include_str!("tracker.sql")).await? {
            let reason = match text(&r, "reason")? {
                "both_changed" => "Both the task and the linked issue changed since the last sync.",
                "closed_in_review" => {
                    "The linked issue was closed while the task waits for review; the platform owns acceptance."
                }
                "closed_not_cancellable" => {
                    "The linked issue was closed while the task is running and cannot be cancelled now."
                }
                "task_closed" => {
                    "The linked issue changed after the task was accepted or cancelled."
                }
                _ => return Err(Problem::Internal),
            };
            let mut v = item(
                "tracker_conflict",
                record("tracker_conflict", &r["id"], &r["title"]),
                format!(
                    "{reason} Sync with the linked issue is stopped until an owner or admin keeps one version."
                ),
                role("admin"),
                &date(&r["detected_at"])?,
                link(
                    "task",
                    &r["task_id"],
                    Some("evidence"),
                    Some("tracker_conflict"),
                ),
            );
            v["tracker"] = json!({"conflictId":r["id"],"conflictVersion":r["version"],"linkId":r["link_id"],"taskId":r["task_id"],
                "issueNumber":r["issue_number"],"issueUrl":r["issue_url"],"repository":r["repository"],"reason":r["reason"]});
            q.add_row(v, &r)?;
        }
    }
    if q.want("review_question") && aicos_authz::can(&ctx.role, "task.write") {
        for r in q.rows(ctx, include_str!("review_questions.sql")).await? {
            let who = r["reviewer_name"].as_str().unwrap_or("The reviewer");
            let subject = if r["run_id"].is_null() {
                "evidence"
            } else {
                "a run"
            };
            let mut v = item(
                "review_question",
                record("review_question", &r["id"], &r["title"]),
                format!(
                    "{who} asks your opinion on {subject} of this task. Your answer is shown beside it; the review decision stays theirs."
                ),
                you(),
                &date(&r["created_at"])?,
                link("task", &r["task_id"], None, Some("review_question")),
            );
            v["runId"] = r["run_id"].clone();
            q.add_row(v, &r)?;
        }
    }
    Ok(())
}
