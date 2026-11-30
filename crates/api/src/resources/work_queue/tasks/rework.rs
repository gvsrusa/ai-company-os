use super::*;

fn cannot_start(role: Option<&str>, state: Option<&str>) -> Option<(&'static str, &'static str)> {
    match (role, state) {
        (None | Some("service"), _) => Some(("not_a_member", "is no longer a member")),
        (_, Some("suspended")) => Some(("suspended", "is suspended")),
        (Some(r), Some("active")) if aicos_authz::can(r, "run.start") => None,
        (_, Some("active")) => Some((
            "role_cannot_start_runs",
            "is in a role that cannot start runs",
        )),
        _ => Some(("invited", "has not joined yet")),
    }
}
pub(super) async fn collect(ctx: &mut TenantScope, q: &mut Queue<'_>) -> Result<(), Problem> {
    let mut handoffs = HashSet::new();
    if q.want("failed_handoff") || q.want("rework_requested") {
        for r in q.rows(ctx, include_str!("../handoffs.sql")).await? {
            handoffs.insert(text(&r, "id")?.to_owned());
            let author = cannot_start(r["role"].as_str(), r["state"].as_str()).is_none();
            if !q.want("failed_handoff") || (author && r["created_by"] != ctx.user) {
                continue;
            }
            let raw = r["failure_reason"]
                .as_str()
                .unwrap_or("no reason was recorded");
            let reason = raw.strip_suffix('.').unwrap_or(raw);
            let agent = text(&r, "agent_name")?;
            let detail = if author {
                format!(
                    "The run you authorized for {agent} did not start: {reason}. Start it now or authorize it again."
                )
            } else {
                format!(
                    "A run authorized for {agent} did not start, and the person who authorized it can no longer start runs: {reason}. Start it now or authorize it again."
                )
            };
            let since = if r["failed_at"].is_null() {
                json!("1970-01-01T00:00:00.000Z")
            } else {
                date(&r["failed_at"])?
            };
            q.add_row(
                task_item(
                    "failed_handoff",
                    &r,
                    detail,
                    if author { you() } else { role("member") },
                    since,
                    Some("handoff"),
                ),
                &r,
            )?;
        }
    }
    if q.want("authorization_expired") {
        for r in q.rows(ctx, include_str!("../expired.sql")).await? {
            let author = cannot_start(r["role"].as_str(), r["state"].as_str()).is_none();
            if author && r["created_by"] != ctx.user {
                continue;
            }
            let agent = text(&r, "agent_name")?;
            let blocker = text(&r, "blocker_title")?;
            let n = r["n"].as_i64().ok_or(Problem::Internal)?;
            let others = if n > 1 {
                format!(" and {} other open task(s)", n - 1)
            } else {
                String::new()
            };
            let detail = if author {
                format!(
                    "The run you authorized for {agent} expired while the task still waits for \"{blocker}\"{others}, so it will not start when that work is accepted. Review the terms and renew it."
                )
            } else {
                format!(
                    "A run authorized for {agent} expired while the task still waits for \"{blocker}\"{others}, and the person who authorized it can no longer start runs. Review the terms and renew it."
                )
            };
            let since = date(&r["expires_at"])?;
            let mut v = task_item(
                "authorization_expired",
                &r,
                detail,
                if author { you() } else { role("member") },
                since.clone(),
                Some("handoff"),
            );
            v["authorization"] = json!({"intentId":r["intent_id"],"agentId":r["agent_id"],"agentName":agent,"expiredAt":since,"authorizedBy":r["created_by"],
                "blocker":{"taskId":r["blocker_id"],"title":blocker,"state":r["blocker_state"]},"openBlockers":n});
            q.add_row(v, &r)?;
        }
    }
    if q.want("rework_requested") {
        for r in q.rows(ctx, include_str!("../rework.sql")).await? {
            if handoffs.contains(text(&r, "id")?) {
                continue;
            }
            let initiator = r["initiated_by"].as_str();
            let init_why =
                cannot_start(r["initiator_role"].as_str(), r["initiator_state"].as_str());
            let creator_why = cannot_start(r["creator_role"].as_str(), r["creator_state"].as_str());
            let use_initiator =
                initiator.is_some() && (init_why.is_none() || creator_why.is_some());
            let (responsible, as_role, why) = if use_initiator {
                (&r["initiated_by"], "run_initiator", init_why)
            } else {
                (&r["created_by"], "task_creator", creator_why)
            };
            if (why.is_some() && !admin(ctx)) || (why.is_none() && responsible != &ctx.user) {
                continue;
            }
            let routed = if let Some((_, why)) = why {
                format!(
                    " The person who {} {why}, so it falls to admins and owners.",
                    if use_initiator {
                        "started the reviewed run"
                    } else {
                        "created the task"
                    }
                )
            } else if !use_initiator && initiator.is_some() {
                format!(
                    " The person who started the reviewed run {}, so it falls to you as the task's creator.",
                    init_why.ok_or(Problem::Internal)?.1
                )
            } else if !use_initiator {
                " No reviewed run was named, so it falls to you as the task’s creator.".into()
            } else {
                String::new()
            };
            let refused = r["refused"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(|s| {
                    format!(
                        "The replacement run did not start: {}. ",
                        s.strip_suffix('.').unwrap_or(s)
                    )
                })
                .unwrap_or_default();
            let what = if use_initiator && why.is_none() {
                "the run you started"
            } else {
                "this work"
            };
            let detail = format!(
                "{refused}A reviewer sent {what} back for changes. Start the replacement run when you are ready; it is given the note and cited evidence.{routed}"
            );
            let mut v = task_item(
                "rework_requested",
                &r,
                detail,
                if why.is_none() { you() } else { role("admin") },
                date(&r["created_at"])?,
                Some("rework"),
            );
            v["runId"] = r["reviewed_run_id"].clone();
            v["transitionId"] = r["transition_id"].clone();
            v["rework"] = json!({"reviewerUserId":r["actor_id"],"note":r["reason"],"reviewedRunId":r["reviewed_run_id"],"agentId":r["agent_id"],
                "evidence":r["evidence"],"continueFrom":r["continuation"],"dispatchRefused":r["refused"]});
            if let Some((reason, _)) = why {
                v["routedFrom"] = json!({"userId":responsible,"as":as_role,"reason":reason});
            }
            q.add_row(v, &r)?;
        }
    }
    Ok(())
}
