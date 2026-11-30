use super::*;
use crate::resources::{
    contract_evidence, merge_mode,
    repositories::{self, github},
    required_checks, secrets,
};

fn refused(e: github::ReadError, token: &str) -> Result<Effect, Problem> {
    if matches!(e, github::ReadError::Json) {
        return Err(Problem::Internal);
    }
    if e.transient() {
        return Err(Problem::NotReadyDetail(
            "GitHub is unavailable right now. Try again shortly.".into(),
        ));
    }
    Ok(Effect::failed(clip(
        &format!("GitHub refused the merge: {}", e.message()).replace(token, "[REDACTED]"),
        2000,
    )))
}
fn clip(s: &str, n: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(n).collect::<Vec<_>>())
}
async fn stale(tx: &mut Tx, key: &str, base: Option<&str>, at: &str) -> Result<(), Problem> {
    sqlx::query("UPDATE pull_requests SET base_branch=coalesce($2,base_branch),observed_at=$3::text::timestamptz,needs_refresh=true WHERE id=$1::text::uuid").bind(key).bind(base).bind(at).execute(&mut **tx).await?;
    Ok(())
}
pub(super) async fn apply(
    app: &App,
    ctx: &mut TenantScope,
    _id: &RequestId,
    company: &str,
    approvers: &[String],
    t: &Value,
) -> Result<Effect, Problem> {
    let key = uuid(t, "pullRequestId")?;
    let row=sqlx::query("SELECT p.url,p.repository_id::text,p.number,r.owner_name,r.repo_name,c.credential_ref,c.status FROM pull_requests p JOIN repositories r ON r.id=p.repository_id LEFT JOIN connections c ON c.id=r.connection_id WHERE p.id=$1::text::uuid AND p.company_id=$2::text::uuid").bind(key).bind(company).fetch_optional(&mut *ctx.tx).await?;
    let mismatch =
        || Effect::failed("The approved target no longer matches the tracked pull request.");
    let Some(row) = row else {
        return Ok(mismatch());
    };
    let owner = text(t, "owner")?;
    let repo = text(t, "repo")?;
    let number = row.try_get::<i32, _>("number")?;
    if t["repositoryId"] != row.try_get::<&str, _>("repository_id")?
        || t["number"] != number
        || !owner.eq_ignore_ascii_case(row.try_get("owner_name")?)
        || !repo.eq_ignore_ascii_case(row.try_get("repo_name")?)
    {
        return Ok(mismatch());
    }
    let mode = match merge_mode::execution_mode(&mut ctx.tx, t).await {
        Err(p @ Problem::ApprovalConflict("merge_mode_changed", _)) => {
            return Ok(Effect::Failed(p));
        }
        r => r?,
    };
    match contract_evidence::verify_approval(&mut ctx.tx, t).await {
        Err(p @ Problem::ContractEvidenceStale(_)) => return Ok(Effect::Failed(p)),
        Err(p @ Problem::ApprovalConflict("contract_evidence_required", _))
            if t.get("contractEvidence").is_none() =>
        {
            return Ok(Effect::Failed(p));
        }
        r => r?,
    }
    let needs_read = match required_checks::live_verdict(&mut ctx.tx, t, None).await {
        Ok(()) => false,
        Err(p @ Problem::ApprovalConflict("required_checks_stale", _)) => {
            return Ok(Effect::Failed(p));
        }
        Err(Problem::ApprovalConflict("required_checks_unmet", _)) => true,
        Err(p) => return Err(p),
    };
    let reference = row
        .try_get::<Option<&str>, _>("credential_ref")?
        .filter(|s| !s.is_empty() && row.get::<Option<&str>, _>("status") == Some("active"))
        .ok_or(Problem::ResourceConflict(
            "The repository has no active GitHub connection.",
        ))?;
    let token = secrets::credential(app, ctx, company, Some(reference), "the API")
        .await?
        .ok_or(Problem::Internal)?;
    let client = app.provider_http.as_ref().ok_or(Problem::Unavailable)?;
    let root = match github::repository_url(owner, repo) {
        Ok(url) => url,
        Err(e) => return refused(e, &token),
    };
    let url = root
        .join(&format!("pulls/{number}"))
        .map_err(|_| Problem::Internal)?;
    let raw = match github::request(client, url, &token).await {
        Ok(v) => v,
        Err(e) => return refused(e, &token),
    };
    let live = repositories::parse_pull(&raw)?;
    let base = live.base.as_deref().ok_or(Problem::Internal)?;
    let head = text(t, "headSha")?;
    let approved_base = text(t, "baseBranch")?;
    let external = mode == "external";
    let at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let already = live.state == "merged";
    if external && live.state == "closed" {
        stale(&mut ctx.tx, key, None, &at).await?;
        return Ok(Effect::Failed(Problem::ApprovalConflict(
            "pull_request_closed_unmerged",
            format!(
                "Pull request #{number} was closed on GitHub without being merged. Nothing is recorded as merged; raise a new request if it is reopened."
            ),
        )));
    }
    if live.head != head {
        if external {
            stale(&mut ctx.tx, key, None, &at).await?
        }
        return Ok(Effect::failed(if external && already {
            format!(
                "Pull request #{number} was merged on GitHub at {}, not the approved head {}. The approval is not completed.",
                clip(&live.head, 12),
                &head[..12]
            )
        } else {
            format!(
                "The pull request head changed from {} to {} after approval. Request a new approval for the new head.",
                &head[..12],
                clip(&live.head, 12)
            )
        }));
    }
    if base != approved_base {
        stale(&mut ctx.tx, key, Some(base), &at).await?;
        let msg = if already && external {
            format!(
                "Pull request #{number} was merged on GitHub into {base}, not the approved {approved_base}. The approval is not completed."
            )
        } else if already {
            format!(
                "Pull request #{number} was merged into {base}, not the approved {approved_base}."
            )
        } else {
            format!(
                "The pull request now targets {base}, not the approved {approved_base}. Request a new approval for the new destination."
            )
        };
        return Ok(Effect::failed(msg));
    }
    if external && !already {
        return Err(Problem::ApprovalConflict(
            "external_merge_pending",
            format!(
                "Pull request #{number} is still open on GitHub. Merge it there at {} into {base}, then record the merge here.",
                &head[..12]
            ),
        ));
    }
    if !already && live.state != "open" {
        return Ok(Effect::failed(format!(
            "Pull request #{number} is {} on GitHub.",
            live.state
        )));
    }
    let mut observed_checks = "not_required";
    let mut check_detail = None;
    if needs_read && (!already || external) {
        match repositories::fresh_checks(client, &root, &token, head).await {
            Ok(checks) => {
                match required_checks::live_verdict(&mut ctx.tx, t, Some(&checks)).await {
                    Ok(()) => observed_checks = "met",
                    Err(p @ Problem::ApprovalConflict(code, _)) if external => {
                        observed_checks = if code == "required_checks_stale" {
                            "stale"
                        } else {
                            "unmet"
                        };
                        check_detail = Some(clip(p.description().2, 1000))
                    }
                    Err(p @ Problem::ApprovalConflict("required_checks_stale", _)) => {
                        return Ok(Effect::Failed(p));
                    }
                    Err(p) => return Err(p),
                }
            }
            Err(Problem::Internal) => return Err(Problem::Internal),
            Err(_) if external => {
                observed_checks = "not_read";
                check_detail =
                    Some("GitHub did not return the check runs of the approved head.".into())
            }
            Err(Problem::LifecycleConflict(detail)) => {
                return Ok(Effect::failed(detail.replacen(
                    "GitHub refused the request:",
                    "GitHub refused the merge:",
                    1,
                )));
            }
            Err(p) => return Err(p),
        }
    }
    let merged = if already {
        if external {
            live.merge_commit.clone()
        } else {
            None
        }
    } else {
        let body = json!({"sha":head,"merge_method":"merge","commit_title":format!("Merge #{number} (approved in AI Company OS)")});
        let endpoint = root
            .join(&format!("pulls/{number}/merge"))
            .map_err(|_| Problem::Internal)?;
        let result =
            match github::send_page(client, endpoint, &token, reqwest::Method::PUT, Some(&body))
                .await
            {
                Ok((v, _)) => v,
                Err(e) => return refused(e, &token),
            };
        if result["merged"] != true {
            let msg = result["message"]
                .as_str()
                .unwrap_or("undefined")
                .replace(token.as_str(), "[REDACTED]");
            return Ok(Effect::failed(clip(
                &format!("GitHub refused the merge: GitHub did not merge: {msg}"),
                2000,
            )));
        }
        Some(text(&result, "sha")?.to_owned())
    };
    let old: String =
        sqlx::query_scalar("SELECT state FROM pull_requests WHERE id=$1::text::uuid FOR UPDATE")
            .bind(key)
            .fetch_one(&mut *ctx.tx)
            .await?;
    if old != "merged" {
        let commit = if already {
            live.merge_commit.as_deref()
        } else {
            merged.as_deref()
        };
        sqlx::query("INSERT INTO pull_request_state_changes(tenant_id,company_id,pull_request_id,from_state,to_state,observed_at,provider_head_sha,provider_merge_commit_sha,provider_merged_at,provider_merged_by,via,actor_type,actor_id)
            VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,'merged',$5::text::timestamptz,$6,$7,$8::text::timestamptz,$9,'approved_merge','human',$10::text::uuid)")
            .bind(&ctx.tenant).bind(company).bind(key).bind(old).bind(&at).bind(head).bind(commit).bind(&live.merged_at).bind(&live.merged_by).bind(&ctx.user).execute(&mut *ctx.tx).await?;
    }
    sqlx::query("UPDATE pull_requests SET state='merged',observed_at=$2::text::timestamptz,needs_refresh=true,merge_commit_sha=coalesce($3,merge_commit_sha) WHERE id=$1::text::uuid")
        .bind(key).bind(&at).bind(&merged).execute(&mut *ctx.tx).await?;
    let mut result = json!({"merged":true,"alreadyMerged":already,"mergeCommitSha":merged,"pullRequestNumber":number,"headSha":head});
    if external {
        extend(
            &mut result,
            &json!({"completedOn":"github","baseBranch":base,"approvedBy":approvers,"github":{"state":"merged","headSha":head,"baseBranch":base,"mergedAt":raw["merged_at"],"mergedBy":live.merged_by,"mergeCommitSha":merged,"observedAt":at},"requiredChecksAtObservation":observed_checks,"providerCiEnforcement":"unknown"}),
        )?;
        if let Some(detail) = check_detail {
            result["requiredChecksDetail"] = json!(detail)
        }
    }
    Ok(Effect::recorded(
        if external {
            "github:pulls/observed-merge"
        } else {
            "github:pulls/merge"
        },
        Some(row.try_get("url")?),
        result,
    ))
}
