use super::*;

pub(super) async fn collect(ctx: &mut TenantScope, q: &mut Queue<'_>) -> Result<(), Problem> {
    let mine = q.want("capability_question") && aicos_authz::can(&ctx.role, "catalog.write");
    let stranded = q.want("capability_question_stranded") && ctx.role == "owner";
    if !mine && !stranded {
        return Ok(());
    }
    for r in q.rows(ctx, include_str!("capability.sql")).await? {
        let assigned = !r["assignment"].is_null();
        let assignment = if assigned {
            json!({"id":r["assignment"],"kind":r["kind"],"assignedBy":r["assigned_by"],"from":r["previous_assignee_id"],"reason":r["assignment_reason"],"assignedAt":date(&r["assigned_at"])?})
        } else {
            Value::Null
        };
        let mut question = json!({"decisionId":r["decision"],"text":r["reason"],"askedBy":r["actor_id"],"askedAt":date(&r["asked_at"])?,
            "requesterProject":{"id":r["project_id"],"name":r["requester"]},"providerProject":{"id":r["provider_id"],"name":r["provider"]},
            "requestedBy":r["requested_by"],"assignment":assignment});
        let provider = text(&r, "provider")?;
        let requester = text(&r, "requester")?;
        let mut since = date(if assigned {
            &r["assigned_at"]
        } else {
            &r["asked_at"]
        })?;
        let (kind, detail, actor, anchor) = if r["holder"] == ctx.user && mine {
            let detail = if assigned {
                format!(
                    "{provider} asked a question about a capability requested for {requester}. It was handed to you; only you can answer it, and the request waits for your answer."
                )
            } else {
                format!(
                    "{provider} asked a question about the capability you requested for {requester}. Only you can answer it; the request waits for your answer."
                )
            };
            ("capability_question", detail, you(), "answer")
        } else if stranded && r["holder"] != ctx.user {
            let (reason, why) = match (r["role"].as_str(), r["state"].as_str()) {
                (None | Some("service"), _) => ("not_a_member", "is no longer a member"),
                (_, Some("suspended")) => ("suspended", "is suspended"),
                (Some(role), Some("active")) if !aicos_authz::can(role, "catalog.write") => (
                    "role_cannot_answer",
                    "is in a role that cannot write the catalog",
                ),
                (_, Some("active")) => continue,
                _ => ("invited", "has not joined yet"),
            };
            let who = r["display_name"].as_str().unwrap_or("A former member");
            let held = if assigned {
                "was handed the question"
            } else {
                "asked for the capability"
            };
            let n = r["recipients"].as_i64().ok_or(Problem::Internal)?;
            let next = if n == 0 {
                "Nobody can receive it now: reinstate or invite a teammate who may write the catalog and made no provider decision on this request.".into()
            } else {
                format!(
                    "Recover it to one of {n} eligible {}; only they can answer it.",
                    if n == 1 { "teammate" } else { "teammates" }
                )
            };
            let lost = date(&r["suspended_at"])?;
            if lost.as_str() > since.as_str() {
                since = lost.clone();
            }
            question["stranded"] = json!({"holder":r["holder"],"reason":reason,"suspensionId":r["suspension"],"since":lost,"eligibleRecipients":n});
            (
                "capability_question_stranded",
                format!(
                    "{provider} asked a question about a capability requested for {requester}. {who}, who {held}, {why}, so the request waits. {next}"
                ),
                role("owner"),
                "question",
            )
        } else {
            continue;
        };
        let mut v = item(
            kind,
            record("capability_request", &r["id"], &r["title"]),
            detail,
            actor,
            &since,
            link("capability_request", &r["id"], None, Some(anchor)),
        );
        v["question"] = question;
        q.add_row(v, &r)?;
    }
    Ok(())
}
