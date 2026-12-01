mod record;
pub(crate) mod report;

use super::{
    RunActivities, Tx, credentials, rejected,
    spend::clipped,
    tool::authorize_effect,
    workspace::{emit, pool_repo, prepared, run, s, seq, target, writes},
};
use aicos_api_core::envelope::WorkEnvelope;
use aicos_worker_execution::{
    Executor, JobError, Mutations, publish, repository::Repository, state,
};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::LazyLock, time::Duration};
use temporalio_common::error::ApplicationFailure;
use temporalio_sdk::activities::{ActivityContext, ActivityError};
use tokio_util::sync::CancellationToken;

type Result<T> = std::result::Result<T, ActivityError>;
static PUBLICATION: LazyLock<jsonschema::Validator> = LazyLock::new(|| {
    jsonschema::options()
        .build(
            &serde_json::from_str(include_str!("../../../contracts/publication.json"))
                .expect("publication result contract"),
        )
        .expect("valid publication result schema")
});

fn invalid(reason: impl Into<String>) -> ActivityError {
    rejected("PoolResultInvalid", reason)
}

fn runtime_error(problem: JobError) -> ActivityError {
    if problem.retryable {
        ActivityError::application(
            ApplicationFailure::builder(problem.message)
                .type_name(problem.kind.into())
                .build(),
        )
    } else {
        rejected(problem.kind, problem.message)
    }
}

fn end(outcome: Value) -> Result<Value> {
    match outcome.get("conflict").and_then(Value::as_str) {
        Some(message) => Err(rejected(
            "PublicationConflict",
            format!(
                "publication_conflict: {message}; nothing was recorded as published. The branch and pull request are shown with the run."
            ),
        )),
        None => Ok(outcome),
    }
}

fn last_files(writes: Vec<Value>) -> Vec<Value> {
    let mut positions = HashMap::new();
    let mut files = Vec::new();
    for write in writes {
        let next = files.len();
        let pos = *positions
            .entry(s(&write, "path").to_owned())
            .or_insert(next);
        if pos == next {
            files.push(write);
        } else {
            files[pos] = write;
        }
    }
    files
}

fn revision(base: &str, files: &[Value]) -> Result<String> {
    if base.len() != 40
        || !base
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return Err(invalid("the publication has no valid pinned base commit"));
    }
    let digests = files
        .iter()
        .map(|f| (s(f, "path"), state::digest(&f["content"])))
        .collect::<Vec<_>>();
    Ok(aicos_workspace::tree_revision(
        base,
        digests.iter().map(|(p, d)| (*p, d.as_deref())).collect(),
    ))
}

async fn event(tx: &mut Tx, scope: &WorkEnvelope, kind: &str, seq: Option<i32>) -> Result<Value> {
    Ok(sqlx::query_scalar(
        "SELECT payload FROM run_events WHERE run_id=$1::text::uuid AND type=$2
         AND ($3::integer IS NULL OR seq=$3) ORDER BY seq LIMIT 1",
    )
    .bind(&scope.run_id)
    .bind(kind)
    .bind(seq)
    .fetch_optional(&mut **tx)
    .await?
    .unwrap_or_default())
}

async fn existing(tx: &mut Tx, scope: &WorkEnvelope) -> Result<Option<Value>> {
    Ok(sqlx::query_scalar(
        "SELECT jsonb_build_object('number',number,'url',url) FROM pull_requests WHERE run_id=$1::text::uuid",
    ).bind(&scope.run_id).fetch_optional(&mut **tx).await?)
}

async fn result_at(tx: &mut Tx, scope: &WorkEnvelope, seq: i32) -> Result<Option<Value>> {
    let held = event(tx, scope, "PUBLICATION_WITHHELD", Some(seq + 1)).await?;
    if !held.is_null() {
        return Ok(Some(report::withheld(
            &held["report"],
            s(&held, "revision"),
        )));
    }
    let repair = event(tx, scope, "TEST_REPAIR_REQUESTED", Some(seq + 1)).await?;
    if !repair.is_null() {
        let bytes: Vec<u8> =
            sqlx::query_scalar("SELECT bytes FROM artifacts WHERE id=$1::text::uuid")
                .bind(s(&repair, "artifactId"))
                .fetch_one(&mut **tx)
                .await?;
        return Ok(Some(report::repair(
            &repair["report"],
            &String::from_utf8_lossy(&bytes),
        )));
    }
    let unchanged = event(tx, scope, "REPOSITORY_CHANGE_MISSING", Some(seq + 1)).await?;
    Ok((!unchanged.is_null()).then(|| unchanged_outcome(&unchanged)))
}

fn unchanged_outcome(m: &Value) -> Value {
    let operations = m["operations"].as_u64().unwrap_or_default();
    let paths = m["paths"].as_u64().unwrap_or_default();
    let what = if operations == 0 {
        "no file was written, edited or deleted".into()
    } else {
        let changed = if paths == 1 {
            "one changed path holds".into()
        } else {
            format!("{paths} changed paths hold")
        };
        let plural = if operations == 1 { "" } else { "s" };
        format!(
            "the {changed} exactly the base commit's content again ({operations} recorded operation{plural})"
        )
    };
    let suffix = if m["afterCorrection"] == true {
        ", again after its one correction"
    } else {
        "; no model step or tool call remained for a correction"
    };
    let base = clipped(s(m, "baseSha"), 12);
    let reason = format!(
        "repository_change_missing: the run requires a repository change, and its final files hold no net change against base commit {base}: {what}{suffix}. Nothing was tested or published, and the task did not go to review."
    );
    let correction = (m["correction"] == "offered").then(|| format!(
        "repository_change_missing: this task requires a repository change, and your final answer left none: {what}. Nothing was tested or published, and the task did not go to review. Make the change the task asks for with the workspace tools (a write, edit or deletion that stays), then give your final answer. If you finish again without a change, the run fails and your answer is shown to the person who started it. This is your one correction; the run's remaining limits and deadline still apply."
    ));
    json!({"unchanged":{"correction":correction,"reason":reason}})
}

async fn unchanged(
    tx: &mut Tx,
    scope: &WorkEnvelope,
    run: &Value,
    seq: i32,
    mut facts: Value,
    correct: bool,
) -> Result<Value> {
    let earlier: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM run_events WHERE run_id=$1::text::uuid
         AND type='REPOSITORY_CHANGE_MISSING' AND payload->>'correction'='offered')",
    )
    .bind(&scope.run_id)
    .fetch_one(&mut **tx)
    .await?;
    facts["correction"] = json!(if correct && !earlier {
        "offered"
    } else {
        "none"
    });
    if earlier {
        facts["afterCorrection"] = true.into()
    }
    emit(
        tx,
        scope,
        s(run, "company_id"),
        seq + 1,
        "REPOSITORY_CHANGE_MISSING",
        &facts,
    )
    .await?;
    Ok(unchanged_outcome(&facts))
}

async fn repository(tx: &mut Tx, run: &Value) -> Result<Value> {
    let repo = sqlx::query_scalar::<_, Option<String>>(
        "SELECT repository_id::text FROM tasks WHERE id=$1::text::uuid",
    )
    .bind(s(run, "task_id"))
    .fetch_one(&mut **tx)
    .await?;
    target(tx, &json!(repo), run).await
}

fn branch(scope: &WorkEnvelope, prepared: &Value) -> String {
    let full = format!("aicos/run-{}", scope.run_id);
    if prepared["branch"] == full {
        full
    } else {
        format!("aicos/run-{}", clipped(&scope.run_id, 8))
    }
}

impl RunActivities {
    async fn publication_plan(
        &self,
        tx: &mut Tx,
        scope: &WorkEnvelope,
        input: &Value,
        private: bool,
    ) -> Result<Value> {
        let r = run(tx, scope).await?;
        if let Some(mut pr) = existing(tx, scope).await? {
            if private {
                return Ok(json!({"existing":pr}));
            }
            pr["testsPassed"] = Value::Null;
            return Ok(pr);
        }
        let seq = input.get("seq").map(|_| seq(input)).transpose()?;
        if let Some(seq) = seq
            && let Some(previous) = result_at(tx, scope, seq).await?
        {
            return Ok(previous);
        }
        if private {
            self.require_pool(tx, scope).await?;
        }
        let repo = repository(tx, &r).await?;
        let p = prepared(tx, scope).await?;
        if repo.is_null() || p.is_null() {
            return Ok(json!({"nothing":true}));
        }
        let operations = writes(tx, scope, true).await?;
        let base = s(&p, "baseSha");
        let require_change = r["repository_change_required"] == true && seq.is_some();
        if operations.is_empty() {
            if let Some(seq) = seq.filter(|_| require_change) {
                let facts = json!({"revision":revision(base, &[])?, "baseSha":base, "operations":0, "paths":0});
                return unchanged(tx, scope, &r, seq, facts, input["correct"] == true).await;
            }
            return Ok(json!({"nothing":true}));
        }
        let files = last_files(operations);
        // Reject a corrupt pinned base before retrieving a provider credential.
        revision(base, &files)?;
        let previous = event(tx, scope, "TEST_REPAIR_REQUESTED", None).await?;
        let continuation = p
            .get("continuation")
            .filter(|c| c.is_object())
            .map(|c| json!({"number":c["number"],"headSha":c["headSha"]}));
        let repository = if private {
            pool_repo(scope, &repo)?
        } else {
            json!({"tenantId":scope.tenant_id,"runId":scope.run_id,"owner":repo["owner"],"name":repo["name"],"credentialRef":repo["credentialRef"]})
        };
        let mut plan = json!({
            "repo":repository,"baseSha":base,"defaultBranch":p["defaultBranch"],"branch":branch(scope,&p),
            "paths":files.iter().map(|f| &f["path"]).collect::<Vec<_>>(),"files":files,
            "taskTitle":clipped(s(input,"taskTitle"),300),"testProfile":report::profile(&r["test_profile"]),
            "continuation":continuation
        });
        for (key, flag) in [
            ("repair", input["repair"] == true && previous.is_null()),
            ("onlyIfGreen", r["publish_only_if_green"] == true),
            ("requireChange", require_change),
        ] {
            if flag {
                plan[key] = true.into();
            }
        }
        Ok(json!({"publish":plan}))
    }

    pub(super) async fn publish_plan(&self, input: Value) -> Result<Value> {
        let scope = self.envelope(s(&input, "token"))?;
        let number = input
            .get("seq")
            .map(|_| seq(&input))
            .transpose()?
            .unwrap_or(0);
        authorize_effect(self, &scope, "publication", number, "pull_request").await?;
        let mut tx = self.transaction(&scope).await?;
        let outcome = self.publication_plan(&mut tx, &scope, &input, true).await?;
        tx.commit().await?;
        Ok(outcome)
    }

    pub(super) async fn publish_record(&self, input: Value) -> Result<Value> {
        let scope = self.envelope(s(&input, "token"))?;
        let mut tx = self.transaction(&scope).await?;
        // ADR-0204: what executed the publication's tests on the private worker, as it reports.
        if input["result"]["sandbox"].is_object() {
            let number = input
                .get("seq")
                .map(|_| seq(&input))
                .transpose()?
                .unwrap_or(0);
            let r = run(&mut tx, &scope).await?;
            super::runtime_inventory::record(
                &mut tx,
                &scope,
                s(&r, "company_id"),
                number,
                "pool",
                &input["result"]["sandbox"],
            )
            .await?;
        }
        let outcome = self.record(&mut tx, &scope, &input, true).await?;
        tx.commit().await?;
        end(outcome)
    }

    pub(super) async fn publish(&self, ctx: &ActivityContext, input: Value) -> Result<Value> {
        let scope = self.envelope(s(&input, "token"))?;
        let number = seq(&input)?;
        authorize_effect(self, &scope, "publication", number, "pull_request").await?;
        let mut tx = self.transaction(&scope).await?;
        let outcome = self
            .publication_plan(&mut tx, &scope, &input, false)
            .await?;
        let Some(plan) = outcome.get("publish") else {
            tx.commit().await?;
            return Ok(if outcome["nothing"] == true {
                Value::Null
            } else {
                outcome
            });
        };
        if !plan["defaultBranch"].is_string() {
            return Err(rejected(
                "WorkspaceRecordInvalid",
                "the prepared workspace has no destination branch",
            ));
        }
        let r = run(&mut tx, &scope).await?;
        let company = s(&r, "company_id");
        let token = credentials::resolve(
            self,
            &mut tx,
            &scope,
            company,
            s(&plan["repo"], "credentialRef"),
        )
        .await?
        .map_err(|error| rejected("SecretUnavailable", error))?;
        // ADR-0204: the publication's tests refuse a retired component before they start.
        let retired = super::runtime_inventory::retirements(&mut tx).await?;
        tx.commit().await?;
        let cancel = CancellationToken::new();
        let mutations = Mutations::default();
        let repo = Repository::new(
            &self.http,
            s(&plan["repo"], "owner"),
            s(&plan["repo"], "name"),
            token,
            &cancel,
            &mutations,
        )
        .map_err(runtime_error)?;
        let dir = super::workspace::dir(&scope);
        let executor = Executor {
            http: self.http.clone(),
            tenant: scope.tenant_id.clone(),
            ollama_url: self.ollama.clone(),
            allow_loopback: self.loopback_models,
            scripted: None,
            output_cap: None,
            runners: vec!["node_test".into(), "python_unittest".into()],
            workspace_root: dir.parent().expect("workspace root").to_owned(),
            retirements: std::sync::Arc::new(std::sync::Mutex::new(retired)),
        };
        let work = publish::run(&executor, repo, &dir, plan, &cancel);
        tokio::pin!(work);
        let mut beat = tokio::time::interval(Duration::from_secs(5));
        let result = loop {
            tokio::select! {
                result = &mut work => break result.map_err(runtime_error)?,
                _ = ctx.cancelled(), if !cancel.is_cancelled() => cancel.cancel(),
                _ = beat.tick() => ctx.record_heartbeat(()).await.map_err(ActivityError::from)?,
            }
        };
        if ctx.is_cancelled() {
            return Err(ActivityError::cancelled());
        }
        let record = json!({"seq":number,"plan":plan,"result":result,"correct":input["correct"]});
        let mut tx = self.transaction(&scope).await?;
        if result["sandbox"].is_object() {
            let r = run(&mut tx, &scope).await?;
            super::runtime_inventory::record(
                &mut tx,
                &scope,
                s(&r, "company_id"),
                number,
                "platform",
                &result["sandbox"],
            )
            .await?;
        }
        let outcome = self.record(&mut tx, &scope, &record, false).await?;
        tx.commit().await?;
        end(outcome)
    }
}
