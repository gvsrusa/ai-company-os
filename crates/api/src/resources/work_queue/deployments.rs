use super::*;
use crate::resources::releases;

struct Followup<'a> {
    detail: &'static str,
    anchor: &'static str,
    episode: String,
    since: &'a Value,
}
fn followup<'a>(
    checks: &'a [Value],
    links: &'a [Value],
    finished: &'a Value,
) -> Option<Followup<'a>> {
    let Some(check) = checks
        .iter()
        .filter(|c| c["correctedById"].is_null())
        .max_by_key(|c| {
            (
                c["observedAt"].as_str(),
                c["createdAt"].as_str(),
                c["id"].as_str(),
            )
        })
    else {
        let first = links
            .iter()
            .filter(|l| l["withdrawnAt"].is_null())
            .map(|l| &l["createdAt"])
            .min_by_key(|t| t.as_str())?;
        return Some(Followup {
            detail: "Went live with a linked remediation and no post-release check yet. Record what you observed.",
            anchor: "verification",
            episode: "unchecked".into(),
            since: if first.as_str() > finished.as_str() {
                first
            } else {
                finished
            },
        });
    };
    if let Some(ids) = check["reliesOnWithdrawnLinkIds"]
        .as_array()
        .filter(|a| !a.is_empty())
    {
        let since = links
            .iter()
            .filter(|l| ids.contains(&l["id"]) && !l["withdrawnAt"].is_null())
            .map(|l| &l["withdrawnAt"])
            .max_by_key(|v| v.as_str())
            .unwrap_or(&check["createdAt"]);
        return Some(Followup {
            detail: "The check that decided it relied on a withdrawn link, so its status is unknown. Record a correction.",
            anchor: "verification",
            episode: format!("check:{}", check["id"].as_str()?),
            since,
        });
    }
    if check["outcome"] != "failed" {
        return None;
    }
    let mut rollback = false;
    for r in check["responses"]
        .as_array()?
        .iter()
        .filter(|r| r["active"] == true)
    {
        if r["kind"] == "remediation_task"
            || r["rollback"]["status"] != "requested"
            || !r["rollback"]["approvalRequestId"].is_null()
        {
            return None;
        }
        rollback = true;
    }
    Some(Followup {
        detail: if rollback {
            "Its post-release check failed and a rollback is requested, but nobody has asked for its promotion approval yet."
        } else {
            "Its post-release check failed. Link a remediation task or request a rollback to an earlier release."
        },
        anchor: "recovery",
        episode: format!("failed:{}", check["id"].as_str()?),
        since: &check["createdAt"],
    })
}

pub(super) async fn collect(ctx: &mut TenantScope, q: &mut Queue<'_>) -> Result<(), Problem> {
    let due = q.want("verification_due");
    let inv = q.want("staging_invalidated");
    if !aicos_authz::can(&ctx.role, "signal.write") || (!due && !inv) {
        return Ok(());
    }
    for r in q.rows(ctx, include_str!("deployments.sql")).await? {
        let on_call = r["state"] == "active"
            && r["role"]
                .as_str()
                .is_some_and(|s| aicos_authz::can(s, "signal.write"));
        if (on_call && r["on_call_user_id"] != ctx.user)
            || (!on_call && !matches!(ctx.role.as_str(), "admin" | "owner"))
        {
            continue;
        }
        let routing = if on_call {
            " You are on call for this application."
        } else if r["on_call_user_id"].is_null() {
            " No on-call person is set for this application, so it falls to admins and owners."
        } else {
            " Its on-call person can no longer record checks, so it falls to admins and owners."
        };
        let rev = text(&r, "revision")?.chars().take(12).collect::<String>();
        let title = json!(format!("{} · {rev} in production", text(&r, "name")?));
        let base = || record("deployment", &r["id"], &title);
        let actor = || if on_call { you() } else { role("admin") };
        if due {
            let checks = releases::verification::checks(&mut ctx.tx, text(&r, "id")?).await?;
            let finished = date(&r["finished_at"])?;
            if let Some(f) = followup(
                &checks,
                r["links"].as_array().ok_or(Problem::Internal)?,
                &finished,
            ) {
                if let Some(id) = q.filter.record {
                    q.delivery_episode = Some(format!("verification:{id}:{}", f.episode));
                }
                q.add_row(
                    item(
                        "verification_due",
                        base(),
                        format!("{}{routing}", f.detail),
                        actor(),
                        f.since,
                        link("deployment", &r["id"], None, Some(f.anchor)),
                    ),
                    &r,
                )?;
            }
        }
        if inv && !r["staging_check_id"].is_null() && !r["staging_deployment_id"].is_null() {
            let d = json!({"id":r["id"],"status":r["status"],"environment":"production","applicationId":r["application_id"],
                "stagingDeploymentId":r["staging_deployment_id"],"stagingCheckId":r["staging_check_id"]});
            let staging = releases::staging_view::view(&mut ctx.tx, &d).await?;
            let i = &staging["invalidation"];
            if i.is_null() || !i["addressedByCheckId"].is_null() {
                continue;
            }
            if let Some(id) = q.filter.record {
                q.delivery_episode = Some(format!("staging:{id}:{}", text(i, "key")?));
            }
            let original = if let Some(note) = r["checked"].as_str() {
                let obs = date(&r["observed_at"])?;
                let time = obs
                    .as_str()
                    .and_then(|s| s.get(..16))
                    .ok_or(Problem::Internal)?
                    .replace('T', " ");
                format!(
                    "the staging check “{}” (observed {time} UTC)",
                    clip(note, 80)
                )
            } else {
                "its staging check".into()
            };
            let detail = format!(
                "Live on {original}, which no longer holds: {} Review production and record a check that addresses it.{routing}",
                text(i, "reason")?
            );
            let mut v = item(
                "staging_invalidated",
                base(),
                detail,
                actor(),
                &i["since"],
                link("deployment", &r["id"], None, Some("verification")),
            );
            v["evidenceLink"] = link(
                "deployment",
                &r["staging_deployment_id"],
                None,
                Some("verification"),
            );
            q.add_row(v, &r)?;
        }
    }
    Ok(())
}
