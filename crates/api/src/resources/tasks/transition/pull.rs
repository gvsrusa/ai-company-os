use super::*;
fn head(pr: &Value) -> &str {
    pr["headSha"].as_str().unwrap_or("")
}
fn short(s: &str) -> &str {
    s.get(..12).unwrap_or(s)
}
pub(super) async fn select(
    tx: &mut Tx,
    task: &str,
    run: Option<&str>,
    review: &Value,
    accept: bool,
) -> Result<Value, Problem> {
    let stated = review.get("reviewedPullRequest");
    let none = review["noPullRequestReviewed"] == true;
    if (stated.is_some() || none) && (!accept || stated.is_some() && none) {
        return Err(invalid(
            if accept {
                "Name the pull request you reviewed or state that you reviewed none, not both."
            } else {
                "Only an acceptance names the pull request reviewed."
            },
            if stated.is_some() {
                "reviewedPullRequest"
            } else {
                "noPullRequestReviewed"
            },
            if accept {
                "both were given"
            } else {
                "only on acceptance"
            },
        ));
    }
    if none || !accept {
        return Ok(Value::Null);
    }
    let raw: Option<String> = if let Some(s) = stated {
        let row = sqlx::query_scalar(concat!(
            include_str!("../pull.sql"),
            " WHERE p.task_id=$1::text::uuid AND p.id=$2::text::uuid FOR SHARE OF p"
        ))
        .bind(task)
        .bind(s["pullRequestId"].as_str())
        .fetch_optional(&mut **tx)
        .await?;
        Some(row.ok_or_else(|| {
            Problem::MissingFields(
                "The reviewed pull request is not one of this task's.",
                json!([issue(
                    "reviewedPullRequest.pullRequestId",
                    "Not a pull request of this task."
                )]),
            )
        })?)
    } else {
        sqlx::query_scalar(concat!(include_str!("../pull.sql")," WHERE p.task_id=$1::text::uuid AND ($2::text IS NULL OR p.run_id=$2::text::uuid) ORDER BY p.created_at DESC,p.id DESC LIMIT 1"))
        .bind(task)
        .bind(run)
        .fetch_optional(&mut **tx)
        .await?
    };
    let Some(raw) = raw else {
        return Ok(Value::Null);
    };
    let pr = pull_dto(serde_json::from_str(&raw).map_err(|_| Problem::Internal)?)?;
    if let Some(sel) = stated {
        let n = &pr["number"];
        let sha = head(&pr);
        let checked = head(sel);
        if run.is_some_and(|r| pr["runId"] != r) {
            return Err(invalid(
                &format!(
                    "Pull request #{n} was not opened by the run you reviewed. Select that run's pull request, or no specific run."
                ),
                "reviewedPullRequest.pullRequestId",
                "Not a pull request of the reviewed run.",
            ));
        }
        let changed = if sha != checked {
            Some((
                format!(
                    "moved from {} to {} (checks now {})",
                    short(checked),
                    short(sha),
                    pr["checksStatus"].as_str().unwrap_or("")
                ),
                "reviewedPullRequest.headSha",
            ))
        } else if pr["checksObservationSha256"] != sel["checksObservationSha256"] {
            let coverage = pr["checksCompleteness"]
                .as_str()
                .filter(|s| !s.is_empty() && *s != "complete")
                .map(|c| format!(", {c}"))
                .unwrap_or_default();
            Some((
                format!(
                    "has a different CI read at {} (now {}{coverage})",
                    short(sha),
                    pr["checksStatus"].as_str().unwrap_or("")
                ),
                "reviewedPullRequest.checksObservationSha256",
            ))
        } else {
            None
        };
        if let Some((msg, path)) = changed {
            return Err(Problem::CodedConflict(
                "review_observation_stale",
                format!(
                    "Pull request #{n} {msg} since you reviewed it. Review it as it is now before accepting."
                ),
                Some(json!([issue(
                    path,
                    &format!("#{n} {msg}. Review it as it is now.")
                )])),
            ));
        }
    }
    Ok(pr)
}
pub(super) async fn pin(
    ctx: &mut TenantScope,
    task: &Value,
    transition: &str,
    sel: &Value,
) -> Result<(), Problem> {
    let pr=sqlx::query("SELECT id::text,repository_id::text,number,state,head_sha,head_branch,base_branch,base_sha FROM pull_requests WHERE id=$1::text::uuid AND task_id=$2::text::uuid FOR SHARE")
        .bind(sel["pullRequestId"].as_str())
        .bind(task["id"].as_str())
        .fetch_optional(&mut *ctx.tx)
        .await?;
    let missing = || {
        Problem::MissingFields(
            "The pull request to continue from is not one of this task's, in its repository.",
            json!([issue(
                "continueFrom.pullRequestId",
                "Not a pull request of this task."
            )]),
        )
    };
    let pr = pr.ok_or_else(missing)?;
    let repo: &str = pr.try_get("repository_id")?;
    if task["repositoryId"] != repo {
        return Err(missing());
    }
    let n: i32 = pr.try_get("number")?;
    let state: &str = pr.try_get("state")?;
    let sha: &str = pr.try_get("head_sha")?;
    if state != "open" {
        return Err(Problem::ConflictFields(
            format!("Pull request #{n} is {state}; only an open pull request can be continued."),
            json!([issue(
                "continueFrom.pullRequestId",
                &format!("#{n} is {state}.")
            )]),
        ));
    }
    if sha != head(sel) {
        return Err(Problem::ConflictFields(
            format!(
                "Pull request #{n} moved to {} since you reviewed {}; review the new head first.",
                short(sha),
                short(head(sel))
            ),
            json!([issue("continueFrom.headSha", "The pull request moved.")]),
        ));
    }
    sqlx::query("INSERT INTO rework_continuations(tenant_id,company_id,task_id,transition_id,pull_request_id,repository_id,pr_number,head_sha,head_branch,base_branch,base_sha,created_by)
        SELECT tenant_id,company_id,task_id,$2::text::uuid,id,repository_id,number,head_sha,head_branch,base_branch,base_sha,$3::text::uuid FROM pull_requests WHERE id=$1::text::uuid")
        .bind(pr.try_get::<&str,_>("id")?)
        .bind(transition)
        .bind(&ctx.user)
        .execute(&mut *ctx.tx)
        .await?;
    Ok(())
}
