use super::*;

async fn open_suspension(ctx: &mut TenantScope, holder: &str) -> Result<Option<String>, Problem> {
    let suspension = sqlx::query_scalar(
        "SELECT s.id::text FROM membership_suspensions s
           JOIN memberships m ON m.user_id=s.user_id AND m.tenant_id=s.tenant_id
          WHERE m.state='suspended' AND s.user_id=$1::text::uuid
            AND NOT EXISTS (SELECT 1 FROM membership_reinstatements r
                            WHERE r.suspension_id=s.id AND r.tenant_id=s.tenant_id)
          ORDER BY s.created_at DESC,s.id DESC LIMIT 1",
    )
    .bind(holder)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    Ok(suspension)
}

fn takeover(episode: &str) -> Option<(&str, &str)> {
    episode.strip_prefix("takeover:")?.split_once(':')
}

async fn plan(
    ctx: &mut TenantScope,
    kind: &str,
    episode: &str,
    id: &str,
    item: &Value,
) -> Result<bool, Problem> {
    let row = sqlx::query_as::<_, (String, Option<String>, String)>(
        "SELECT d.planning_run_id::text, a.id::text, coalesce(a.assignee_id,d.created_by)::text
           FROM plan_drafts d
           LEFT JOIN LATERAL (SELECT id,assignee_id FROM plan_review_assignments
                              WHERE draft_id=d.id ORDER BY revision DESC LIMIT 1) a ON true
          WHERE d.id=$1::text::uuid AND d.status=$2",
    )
    .bind(id)
    .bind(if kind == "plan_failed" {
        "failed"
    } else {
        "ready"
    })
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some((run, assignment, holder)) = row else {
        return Ok(false);
    };
    if kind == "plan_failed" {
        return Ok(episode == format!("plan_failed:{id}:{run}"));
    }
    let suffix = assignment
        .map(|id| format!(":review:{id}"))
        .unwrap_or_default();
    let expected = format!("plan:{id}:{run}{suffix}");
    if let Some((suspension, base)) = takeover(episode) {
        return Ok(base == expected
            && item["actor"]["type"] == "role"
            && open_suspension(ctx, &holder).await?.as_deref() == Some(suspension));
    }
    Ok(expected == episode)
}

async fn task(
    ctx: &mut TenantScope,
    kind: &str,
    episode: &str,
    id: &str,
    item: &Value,
) -> Result<bool, Problem> {
    let row = sqlx::query_as::<_, (String, Option<String>)>(
        "SELECT 'task:'||t.id::text||':'||coalesce(x.id::text,'v'||t.version::text),
                CASE WHEN t.state='in_review' AND t.reviewer_user_id=$2::text::uuid
                          AND t.reviewer_assigned_at>x.created_at
                     THEN 'review_handoff:task:'||t.id::text||':'||x.id::text||':a'||t.reviewer_assigned_version::text END
           FROM tasks t LEFT JOIN LATERAL (
               SELECT id,created_at FROM task_transitions WHERE task_id=t.id AND to_state=t.state
                ORDER BY created_at DESC,id DESC LIMIT 1) x ON true
          WHERE t.id=$1::text::uuid",
    )
    .bind(id)
    .bind(&ctx.user)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some((expected, handoff)) = row else {
        return Ok(false);
    };
    if kind == "task_review" && episode.starts_with("review_handoff:") {
        return Ok(handoff.as_deref() == Some(episode));
    }
    if let Some((suspension, base)) = takeover(episode) {
        let from = &item["routedFrom"];
        return Ok(base == expected
            && from["reason"] == "suspended"
            && open_suspension(ctx, text(from, "userId")?)
                .await?
                .as_deref()
                == Some(suspension));
    }
    Ok(expected == episode)
}

pub(super) async fn current(
    ctx: &mut TenantScope,
    kind: &str,
    episode: &str,
    id: &str,
    item: &Value,
    deployment_episode: Option<&str>,
) -> Result<bool, Problem> {
    let expected = match kind {
        "rework_requested" => format!("rework:{}", text(item, "transitionId")?),
        "tracker_conflict" | "review_question" => format!("{kind}:{id}"),
        "verification_due" | "staging_invalidated" => {
            return Ok(deployment_episode == Some(episode));
        }
        "capability_question" | "capability_question_stranded" => {
            let q = &item["question"];
            let decision = text(q, "decisionId")?;
            let assignment = q["assignment"]["id"].as_str().unwrap_or("requester");
            if kind == "capability_question" {
                format!("question:{decision}:{assignment}")
            } else {
                let stranded = &q["stranded"];
                let cause = stranded["suspensionId"]
                    .as_str()
                    .or(stranded["reason"].as_str())
                    .ok_or(Problem::Internal)?;
                if cause == "suspended" {
                    return Ok(false);
                }
                format!("stranded:{decision}:{assignment}:{cause}")
            }
        }
        "knowledge_correction" => {
            let c = &item["knowledgeCorrection"];
            let key = if c["correction"] == "invalidated" {
                "invalidated".to_string()
            } else {
                let status = if c["currentInvalidated"] == true {
                    "invalidated"
                } else {
                    "current"
                };
                format!("{}:{status}", text(c, "currentId")?)
            };
            format!("knowledge_reopened:{id}:{key}")
        }
        "plan_ready" | "plan_failed" => return plan(ctx, kind, episode, id, item).await,
        "task_review" | "failed_run" | "blocked_task" => {
            return task(ctx, kind, episode, id, item).await;
        }
        "run_outcome_unknown" => {
            let period: Option<String> = sqlx::query_scalar(
                "SELECT c.unknown_episode::text FROM run_outcome_checks c
                   JOIN agent_runs r ON r.id=c.run_id AND r.tenant_id=c.tenant_id
                  WHERE r.id=$1::text::uuid AND r.state IN ('queued','running')
                    AND c.state='unknown' AND c.workflow_status IN ('NOT_FOUND','UNREACHABLE')
                    AND c.unknown_streak>=2 AND c.unknown_episode IS NOT NULL",
            )
            .bind(id)
            .fetch_optional(&mut *ctx.tx)
            .await?;
            let Some(period) = period else {
                return Ok(false);
            };
            format!("outcome_unknown:{period}")
        }
        "migration_ready" => {
            let current: Option<String> = sqlx::query_scalar(
                "SELECT 'migration:'||m.id::text||':'||coalesce(x.id::text,t.state)
                   FROM consumer_migrations m JOIN tasks t ON t.id=m.migration_task_id
                   JOIN interface_versions v ON v.id=m.interface_version_id
                   LEFT JOIN LATERAL (SELECT id FROM task_transitions WHERE task_id=t.id AND to_state=t.state
                                      ORDER BY created_at DESC,id DESC LIMIT 1)x ON true
                  WHERE m.id=$1::text::uuid AND m.status IN ('pending','in_progress')
                    AND t.state IN ('accepted','cancelled') AND v.lifecycle='deprecated'",
            ).bind(id).fetch_optional(&mut *ctx.tx).await?;
            return Ok(current.as_deref() == Some(episode));
        }
        "approval" | "failed_handoff" => return Ok(true),
        _ => return Ok(false),
    };
    Ok(expected == episode)
}
