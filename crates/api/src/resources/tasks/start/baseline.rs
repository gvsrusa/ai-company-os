use super::*;

pub(in crate::resources) struct ProviderHead {
    owner: String,
    name: String,
    token: Option<zeroize::Zeroizing<String>>,
}

impl ProviderHead {
    pub(in crate::resources) async fn load(
        app: &App,
        ctx: &mut TenantScope,
        check: &str,
    ) -> Result<Option<Self>, Problem> {
        let r=sqlx::query("SELECT r.company_id::text,r.owner_name,r.repo_name,r.provider,c.credential_ref FROM repository_baseline_checks b
            JOIN repositories r ON r.id=b.repository_id LEFT JOIN connections c ON c.id=r.connection_id AND c.provider='github' AND c.status='active'
            WHERE b.id=$1::text::uuid").bind(check).fetch_optional(&mut *ctx.tx).await?.ok_or_else(|| Problem::MissingFields("The baseline check was not found for this task.", json!([issue("baselineCheckId", "not a baseline check of this organization")])))?;
        let token = if r.try_get::<&str, _>("provider")? == "github" {
            let Some(reference) = r.try_get::<Option<&str>, _>("credential_ref")? else {
                return Ok(None);
            };
            let Ok(Some(token)) = secrets::credential(
                app,
                ctx,
                r.try_get("company_id")?,
                Some(reference),
                "the API",
            )
            .await
            else {
                return Ok(None);
            };
            Some(token)
        } else {
            None
        };
        Ok(Some(Self {
            owner: r.try_get("owner_name")?,
            name: r.try_get("repo_name")?,
            token,
        }))
    }
    pub(in crate::resources) async fn read(self, app: &App) -> Option<String> {
        repositories::observe(
            app,
            &self.owner,
            &self.name,
            self.token.as_ref().map(|s| s.as_str()),
        )
        .await
        .ok()
        .flatten()
        .map(|r| r.head)
    }
}

pub(super) async fn validate(
    tx: &mut Tx,
    task: &PgRow,
    agent: &PgRow,
    check: &str,
    head: Option<&str>,
    continuation: bool,
) -> Result<String, Problem> {
    let c=sqlx::query("SELECT status, commit_sha, repository_id::text, worker_pool_id::text, test_profile::text, runner_image, default_branch,
        owner_name,repo_name, coalesce(report->>'outcome'='passed' AND report->'passed'='true'::jsonb,false) AS passed
        FROM repository_baseline_checks WHERE id=$1::text::uuid AND company_id=$2::text::uuid")
        .bind(check).bind(task.try_get::<&str,_>("company_id")?).fetch_optional(&mut **tx).await?.ok_or_else(||Problem::MissingFields(
            "The baseline check was not found for this task.",json!([issue("baselineCheckId","not a baseline check of this company")])
        ))?;
    let sha: &str = c.try_get("commit_sha")?;
    let short = sha.chars().take(12).collect::<String>();
    let completed = c.try_get::<&str, _>("status")? == "completed";
    let unavailable = |why: String| term("baseline_start_unavailable", why);
    let stale = |why: String| term("baseline_start_stale", why);
    if !completed || !c.try_get::<bool, _>("passed")? {
        return Err(unavailable(if completed {
            format!(
                "The baseline check of {short} did not pass, so there is no tested baseline to start from. Start the run without it, or fix the tests first."
            )
        } else {
            format!(
                "The baseline check of {short} has not completed, so there is no tested baseline to start from."
            )
        }));
    }
    let repo: &str = c.try_get("repository_id")?;
    if Some(repo) != task.try_get::<Option<&str>, _>("repository_id")? {
        return Err(stale("The baseline check tested another repository than the task’s. Check the task’s repository, then start again.".into()));
    }
    let prior_pool = c.try_get::<Option<&str>, _>("worker_pool_id")?;
    let pool = agent.try_get::<Option<&str>, _>("worker_pool_id")?;
    if prior_pool != pool {
        let env = |p: Option<&str>| {
            if p.is_some() {
                "a private worker pool"
            } else {
                "the platform worker"
            }
        };
        return Err(stale(format!(
            "The baseline check ran on {}, and {} runs on {}{}. Check on the employee’s environment, then start again.",
            env(prior_pool),
            agent.try_get::<&str, _>("name")?,
            env(pool),
            if prior_pool.is_some() && pool.is_some() {
                " that is another pool"
            } else {
                ""
            }
        )));
    }
    sqlx::query(
        "SELECT version FROM repository_test_profiles WHERE repository_id=$1::text::uuid FOR SHARE",
    )
    .bind(repo)
    .fetch_optional(&mut **tx)
    .await?;
    let now = profiles::view(tx, repo).await?;
    let checked = profiles::snapshot(
        &serde_json::from_str(c.try_get("test_profile")?).map_err(|_| Problem::Internal)?,
        c.try_get("runner_image")?,
    );
    if checked["runner"] != now["runner"] || checked["version"] != now["version"] {
        return Err(stale(format!(
            "The repository’s test profile changed since the baseline check (version {}, now {}). Check again, then start.",
            checked["version"], now["version"]
        )));
    }
    if checked["image"] != now["image"] {
        return Err(stale(
            "The test runner image changed since the baseline check. Check again, then start."
                .into(),
        ));
    }
    let head=head.ok_or_else(||unavailable(format!("GitHub did not report the head of {}/{} right now, so the tested baseline could not be confirmed; nothing was started. Try again shortly.",c.get::<&str,_>("owner_name"),c.get::<&str,_>("repo_name"))))?;
    if head != sha {
        return Err(stale(format!(
            "{} moved from the tested {short} to {}; nothing was started. Check the new head, or start without a tested baseline.",
            c.try_get::<&str, _>("default_branch")?,
            head.chars().take(12).collect::<String>()
        )));
    }
    if continuation {
        return Err(unavailable("This rework continues the pull request the reviewer saw, so it starts from that pull request, not from a tested baseline.".into()));
    }
    Ok(sha.into())
}
