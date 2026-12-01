use super::{PlanningActivities, WorkEnvelope, baseline_pool, rejected, text};
use crate::hosted::{credentials, spend::clipped};
use aicos_sandbox::report::{Output, Runner, classify};
use aicos_worker_execution::{Mutations, repository::Repository, state, worktree};
use ring::digest::{SHA256, digest};
use serde_json::{Value, json};
use std::sync::LazyLock;
use temporalio_sdk::activities::{ActivityContext, ActivityError};
use tokio_util::sync::CancellationToken;

static SPECS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../packages/domain/src/test-runner-specs.json"
    ))
    .unwrap()
});

fn profile(v: &Value) -> Value {
    if SPECS.get(text(v, "runner")).is_some()
        && v["version"].as_u64().is_some()
        && v["timeoutSeconds"]
            .as_u64()
            .is_some_and(|s| (30..=150).contains(&s))
    {
        return json!({"runner":v["runner"],"version":v["version"],"timeoutSeconds":v["timeoutSeconds"]});
    }
    json!({"runner":"node_test","version":0,"timeoutSeconds":120})
}
pub(super) async fn connection(tx: &mut super::Tx, check: &Value) -> Result<Value, ActivityError> {
    let connection=sqlx::query_scalar::<_,Value>("SELECT jsonb_build_object('credential',credential_ref,'company',company_id::text) FROM connections WHERE id=$1::text::uuid AND status='active' AND nullif(credential_ref,'') IS NOT NULL")
        .bind(text(check,"connection_id")).fetch_optional(&mut **tx).await?;
    connection.ok_or_else(|| {
        rejected(
            "BaselineCheckFailed",
            format!(
                "{}/{} has no active GitHub connection any more",
                text(check, "owner_name"),
                text(check, "repo_name")
            ),
        )
    })
}
async fn platform(
    app: &PlanningActivities,
    scope: &WorkEnvelope,
    check: &Value,
    profile: &Value,
    cancel: &CancellationToken,
) -> Result<Value, ActivityError> {
    let mut tx = app.host.transaction(scope).await?;
    let conn = connection(&mut tx, check).await?;
    let token = credentials::resolve(
        &app.host,
        &mut tx,
        scope,
        text(&conn, "company"),
        text(&conn, "credential"),
    )
    .await?
    .map_err(|error| rejected("SecretUnavailable", error))?;
    // ADR-0204: a retired component refuses the check before any container starts.
    let retired = crate::hosted::runtime_inventory::retirements(&mut tx).await?;
    tx.commit().await?;
    let mutations = Mutations::default();
    let repo = Repository::new(
        &app.http,
        text(check, "owner_name"),
        text(check, "repo_name"),
        token,
        cancel,
        &mutations,
    )
    .map_err(|e| rejected("ProviderError", e.message))?;
    let sha = text(check, "commit_sha");
    let tar = repo.archive(sha).await.map_err(|e| {
        rejected(
            "ProviderError",
            format!(
                "GitHub refused the download of {}: {}",
                sha.get(..12).unwrap_or(sha),
                e.message
            ),
        )
    })?;
    let root = std::env::temp_dir().join("aicos-workspaces");
    tokio::fs::create_dir_all(&root).await?;
    let tmp = tempfile::Builder::new()
        .prefix("baseline-")
        .tempdir_in(root)?;
    let work = tmp.path().join("source");
    state::extract(&tar, &work, Some(cancel))
        .map_err(|e| rejected("RepositoryNotReady", e.message))?;
    worktree::sandbox(&work, profile, cancel, &retired)
        .await
        .map_err(|e| rejected("BaselineCheckFailed", e.message))
}
pub(super) async fn run(
    app: &PlanningActivities,
    ctx: &ActivityContext,
    scope: &WorkEnvelope,
) -> Result<String, ActivityError> {
    let mut tx = app.host.transaction(scope).await?;
    let check = sqlx::query_scalar::<_, Value>(
        "SELECT to_jsonb(c) FROM repository_baseline_checks c WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&scope.run_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| rejected("CheckNotFound", "the baseline check was not found"))?;
    if check["status"] == "queued" {
        sqlx::query("UPDATE repository_baseline_checks SET status='running',started_at=now() WHERE id=$1::text::uuid AND status='queued'").bind(&scope.run_id).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    if matches!(check["status"].as_str(), Some("completed" | "failed")) {
        return Ok("already-finished".into());
    }
    let profile = profile(&check["test_profile"]);
    let runner = text(&profile, "runner");
    if check["runner_image"] != SPECS[runner]["image"] {
        return Err(rejected(
            "BaselineCheckFailed",
            format!(
                "this worker runs {runner} in another image than the check pinned ({})",
                text(&check, "runner_image")
            ),
        ));
    }
    let result = if check["execution"] == "pool" {
        baseline_pool::run(app, ctx, scope, &check, &profile).await?
    } else {
        let cancel = CancellationToken::new();
        let task = platform(app, scope, &check, &profile, &cancel);
        tokio::pin!(task);
        tokio::select! {result=&mut task=>Some(result?),_=ctx.cancelled()=>{cancel.cancel();let _=task.await;return Err(ActivityError::cancelled())}}
    };
    let (log, report) = summarize(&profile, result.as_ref());
    let mut tx = app.host.transaction(scope).await?;
    let written=sqlx::query("UPDATE repository_baseline_checks SET status='completed', report=$2,log=$3,log_sha256=$4,finished_at=now() WHERE id=$1::text::uuid AND status='running'")
        .bind(&scope.run_id).bind(&report).bind(log).bind(text(&report,"logSha256")).execute(&mut *tx).await?.rows_affected();
    tx.commit().await?;
    Ok(if written == 0 {
        "already-finished"
    } else {
        "completed"
    }
    .into())
}
fn summarize(profile: &Value, res: Option<&Value>) -> (String, Value) {
    let runner = text(profile, "runner");
    let spec = &SPECS[runner];
    let command = spec["argv"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join(" ");
    let output = res.map(|r| Output {
        stdout: text(r, "stdout"),
        stderr: text(r, "stderr"),
        success: r["exitCode"] == 0,
        timed_out: r["timedOut"] == true,
    });
    let log = match res {
        Some(r) => format!(
            "$ {command}\n# exit {}{} after {} ms\n\n{}\n{}",
            r["exitCode"],
            if r["timedOut"] == true {
                " (timed out)"
            } else {
                ""
            },
            r["durationMs"],
            text(r, "stdout"),
            text(r, "stderr")
        ),
        None => {
            format!("$ {command}\n# not run: this worker does not offer the {runner} test runner\n")
        }
    };
    let sha = format!("sha256:{}", hex::encode(digest(&SHA256, log.as_bytes())));
    let mut report = serde_json::to_value(classify(
        if runner == "python_unittest" {
            Runner::Python
        } else {
            Runner::Node
        },
        output,
    ))
    .unwrap();
    let fields = json!({"runner":runner,"profileVersion":profile["version"],"command":command,"image":spec["image"],"passed":report["outcome"]=="passed","exitCode":res.and_then(|r|r.get("exitCode")),"timedOut":res.is_some_and(|r|r["timedOut"]==true),"logSha256":sha});
    report
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    (log, report)
}
pub(super) async fn fail(
    app: &PlanningActivities,
    scope: &WorkEnvelope,
    reason: &str,
) -> Result<String, ActivityError> {
    let mut tx = app.host.transaction(scope).await?;
    let written=sqlx::query("UPDATE repository_baseline_checks SET status='failed',failure_reason=$2,finished_at=now() WHERE id=$1::text::uuid AND status IN ('queued','running')")
        .bind(&scope.run_id).bind(if reason.is_empty(){"the check failed".into()}else{clipped(reason,1000)}).execute(&mut *tx).await?.rows_affected();
    tx.commit().await?;
    Ok(if written == 0 {
        "already-finished"
    } else {
        "failed"
    }
    .into())
}
