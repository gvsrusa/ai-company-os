use super::super::{
    tool::artifact,
    workspace::{emit, prepared, run, writes},
};
use super::{
    PUBLICATION, Result, RunActivities, Tx, WorkEnvelope, branch, event, existing, invalid,
    last_files, report, repository, result_at, revision, s, seq, unchanged,
};
use serde_json::{Value, json};
use std::collections::HashSet;

fn event_fields(event: &mut Value, fields: &Value) {
    event
        .as_object_mut()
        .expect("event object")
        .extend(fields.as_object().expect("additional event fields").clone());
}

fn conflict_message(kind: &str) -> Result<&'static str> {
    Ok(match kind {
        "branch_other_parent" => {
            "the run branch already exists on another base commit, so it does not hold the tested code"
        }
        "branch_other_tree" => {
            "the run branch already exists with other file content than the tested workspace"
        }
        "pull_request_head_moved" => {
            "the pull request for the run branch is at another commit than the run's verified commit"
        }
        "pull_request_retargeted" => {
            "the pull request for the run branch targets another branch than the destination"
        }
        "pull_request_closed" => "the pull request for the run branch was closed without merge",
        "pull_request_other_repository" => "the pull request is not in the run's repository",
        _ => {
            return Err(invalid(
                "the private worker reported an unknown publication conflict",
            ));
        }
    })
}

fn verify_pr(publication: &Value, target: &Value) -> Result<()> {
    let pr = &publication["pr"];
    let expected = format!(
        "https://github.com/{}/{}/pull/{}",
        s(target, "owner"),
        s(target, "name"),
        pr["number"]
    );
    if !s(pr, "url").eq_ignore_ascii_case(&expected) {
        return Err(invalid(
            "the private worker returned an invalid publication: the pull request is not in the run's GitHub repository",
        ));
    }
    if pr["state"] != "open" && !(publication["recovered"] == true && pr["state"] == "merged") {
        return Err(invalid(format!(
            "the private worker returned an invalid publication: the pull request is {}, not open",
            s(pr, "state")
        )));
    }
    Ok(())
}

struct Publication<'a> {
    scope: &'a WorkEnvelope,
    run: &'a Value,
    repo: &'a Value,
    plan: &'a Value,
    result: &'a Value,
    prepared: &'a Value,
    previous_repair: &'a Value,
    revision: &'a str,
    seq: i32,
    private: bool,
}

impl Publication<'_> {
    fn company(&self) -> &str {
        s(self.run, "company_id")
    }

    fn correlation(&self) -> String {
        self.run["correlation_id"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
    }

    fn deletions(&self) -> Result<Value> {
        let asked = self.plan["files"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|f| f["content"].is_null())
            .map(|f| s(f, "path"))
            .collect::<HashSet<_>>();
        let Some(deleted) = self.result["deleted"].as_array() else {
            return if asked.is_empty() {
                Ok(json!({}))
            } else {
                Err(invalid(
                    "the private worker did not report the deletions of the recorded files it was given",
                ))
            };
        };
        let actual = deleted.iter().map(|d| s(d, "path")).collect::<HashSet<_>>();
        if actual.len() != deleted.len() || !actual.is_subset(&asked) {
            return Err(invalid(
                "the private worker reported a deletion the run did not record",
            ));
        }
        Ok(if deleted.is_empty() {
            json!({})
        } else {
            json!({"deleted":deleted})
        })
    }

    async fn record(self, tx: &mut Tx) -> Result<Value> {
        let status = s(self.result, "status");
        if status == "published" {
            verify_pr(self.result, self.repo)?;
        }
        let deleted = self.deletions()?;
        let profile = report::profile(&self.run["test_profile"]);
        let runner = s(&profile, "runner");
        let actual = s(self.result, "testRunner");
        if actual != runner {
            return Err(invalid(format!(
                "the private worker ran {actual}, not the run's test profile {runner}"
            )));
        }
        let sandbox = &self.result["sandbox"];
        let log = report::log(runner, sandbox);
        let art = artifact(
            tx,
            self.scope,
            self.company(),
            "test_log",
            "text/plain; charset=utf-8",
            &log,
        )
        .await?;
        let report = report::summarize(&profile, sandbox, &art["sha256"]);
        let passed = report["passed"] == true;
        let only_if_green =
            self.plan["onlyIfGreen"] == true || self.run["publish_only_if_green"] == true;
        let repaired = !self.previous_repair.is_null();
        match status {
            "repair"
                if self.plan["repair"] != true
                    || repaired
                    || !report::repairable(&report, sandbox) =>
            {
                return Err(invalid(
                    "the private worker withheld the publication although no repair was available for this report",
                ));
            }
            "withheld" if !only_if_green || passed => {
                return Err(invalid(
                    "the private worker withheld the publication although the run did not ask it to for this report",
                ));
            }
            "published" | "conflict" if only_if_green && !passed => {
                return Err(invalid(
                    "the private worker published although the run publishes only if the final tests pass and they did not",
                ));
            }
            _ => {}
        }
        let mut tested = json!({"purpose":"pre-publish verification","exitCode":report["exitCode"],
            "timedOut":report["timedOut"],"artifactId":art["id"],"report":report,"revision":self.revision});
        event_fields(&mut tested, &deleted);
        if self.private {
            tested["workerPool"] = true.into();
        } else {
            tested["verifiedIn"] = "clean_copy".into();
        }
        if status == "repair" {
            tested["repair"] = "offered".into();
        } else if repaired {
            tested["repair"] = "after_repair".into();
        }
        if status == "withheld" {
            tested["publication"] = "withheld".into();
        }
        emit(
            tx,
            self.scope,
            self.company(),
            self.seq,
            "SANDBOX_EXECUTED",
            &tested,
        )
        .await?;
        let mut decision = json!({"revision":self.revision,"artifactId":art["id"],"logSha256":art["sha256"],"report":report});
        if self.private {
            decision["workerPool"] = true.into();
        }
        let (event, value) = match status {
            "repair" => ("TEST_REPAIR_REQUESTED", report::repair(&report, &log)),
            "withheld" => {
                event_fields(&mut decision, &deleted);
                if repaired {
                    decision["afterRepair"] = true.into();
                }
                (
                    "PUBLICATION_WITHHELD",
                    report::withheld(&report, self.revision),
                )
            }
            "conflict" => {
                let mut facts = self.result["conflict"].clone();
                let reason = conflict_message(s(&facts, "kind"))?;
                facts["message"] = reason.into();
                facts["revision"] = self.revision.into();
                facts["correlationId"] = self.correlation().into();
                if self.private {
                    facts["workerPool"] = true.into();
                }
                decision = facts;
                ("PUBLICATION_CONFLICT", json!({"conflict":reason}))
            }
            "published" => return self.pull_request(tx, &art, &report, &deleted).await,
            _ => {
                return Err(invalid(
                    "the worker reported an unexpected publication status",
                ));
            }
        };
        emit(
            tx,
            self.scope,
            self.company(),
            self.seq + 1,
            event,
            &decision,
        )
        .await?;
        Ok(value)
    }

    async fn pull_request(
        &self,
        tx: &mut Tx,
        art: &Value,
        report: &Value,
        deleted: &Value,
    ) -> Result<Value> {
        let pr = &self.result["pr"];
        let number = pr["number"]
            .as_i64()
            .and_then(|n| i32::try_from(n).ok())
            .filter(|&n| n > 0)
            .ok_or_else(|| invalid("the pull request number is invalid"))?;
        let url = s(pr, "url");
        let head = s(self.result, "commitSha");
        let git_branch = s(self.plan, "branch");
        let continuation = &self.prepared["continuation"];
        let base = continuation["baseSha"]
            .as_str()
            .unwrap_or_else(|| s(self.plan, "baseSha"));
        let id: String = sqlx::query_scalar(
            "INSERT INTO pull_requests (tenant_id,company_id,repository_id,task_id,run_id,number,url,
             head_branch,head_sha,base_branch,base_sha,state,observed_at,continues_pull_request_id)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,$7,$8,$9,$10,$11,$12,now(),$13::text::uuid)
             RETURNING id::text",
        ).bind(&self.scope.tenant_id).bind(self.company()).bind(s(self.repo,"id")).bind(s(self.run,"task_id"))
            .bind(&self.scope.run_id).bind(number).bind(url).bind(git_branch).bind(head)
            .bind(s(self.plan,"defaultBranch")).bind(base).bind(s(pr,"state"))
            .bind(continuation["pullRequestId"].as_str()).fetch_one(&mut **tx).await?;
        let draft = self.result["draft"] == true;
        let mut opened = json!({"url":url,"number":number,"headSha":head,"branch":git_branch,
            "testsPassed":report["passed"],"testOutcome":report["outcome"],"draft":draft,
            "revision":self.revision,"correlationId":self.correlation()});
        let mut github = json!({"number":number,"headSha":head,"baseSha":base,"branch":git_branch,
            "files":self.plan["paths"],"draft":draft,"revision":self.revision});
        let mut tested = report.clone();
        tested["revision"] = self.revision.into();
        for receipt in [&mut opened, &mut github, &mut tested] {
            event_fields(receipt, deleted);
            if let Some(tree) = self.result.get("treeSha") {
                receipt["treeSha"] = tree.clone();
            }
        }
        if self.result.get("treeSha").is_none() {
            github["publicationVerified"] = false.into();
        }
        for receipt in [&mut opened, &mut github] {
            if self.result["recovered"] == true {
                receipt["recovered"] = true.into();
            }
            if self.private {
                receipt["workerPool"] = true.into();
                if !draft && report["passed"] == false {
                    receipt["readyDespiteTests"] = true.into();
                }
            }
        }
        if continuation.is_object() {
            opened["continuesNumber"] = continuation["number"].clone();
            github["continues"] =
                json!({"number":continuation["number"],"headSha":continuation["headSha"]});
        }
        if !self.previous_repair.is_null() {
            let repair = report::repair_summary(self.previous_repair, self.revision);
            opened["testRepair"] = repair.clone();
            tested["testRepair"] = repair;
        }
        let sandbox_origin = format!(
            "sandbox:{}{}",
            s(report, "command"),
            if self.private {
                " (private worker pool)"
            } else {
                ""
            }
        );
        let artifact_uri = format!("artifact:{}", s(art, "id"));
        sqlx::query(
            "INSERT INTO evidence_records (tenant_id,company_id,subject_type,subject_id,evidence_type,origin,artifact_uri,content_sha256,summary,verifier_id)
             VALUES ($1::text::uuid,$2::text::uuid,'pull_request',$3::text::uuid,'pull_request','github',$4,NULL,$5,$6::text::uuid),
                    ($1::text::uuid,$2::text::uuid,'pull_request',$3::text::uuid,'provider_test',$7,$8,$9,$10,$6::text::uuid)",
        ).bind(&self.scope.tenant_id).bind(self.company()).bind(&id).bind(url).bind(&github)
            .bind(s(self.run,"agent_id")).bind(&sandbox_origin).bind(&artifact_uri).bind(s(art,"sha256"))
            .bind(&tested).execute(&mut **tx).await?;
        emit(
            tx,
            self.scope,
            self.company(),
            self.seq + 1,
            "PR_OPENED",
            &opened,
        )
        .await?;
        Ok(json!({"url":url,"number":number,"testsPassed":report["passed"]}))
    }
}

impl RunActivities {
    pub(super) async fn record(
        &self,
        tx: &mut Tx,
        scope: &WorkEnvelope,
        input: &Value,
        private: bool,
    ) -> Result<Value> {
        let plan = &input["plan"];
        let result = &input["result"];
        if !PUBLICATION.is_valid(result) || result["status"] == "lost" {
            return Err(invalid(
                "the private worker returned an invalid publication result",
            ));
        }
        let seq = seq(input)?;
        // Serialize repeat receipts from expired or retried activities for the same run.
        sqlx::query("SELECT run_effect_lock($1::text::uuid)")
            .bind(&scope.run_id)
            .execute(&mut **tx)
            .await?;
        let run = run(tx, scope).await?;
        if let Some(mut pr) = existing(tx, scope).await? {
            pr["testsPassed"] = Value::Null;
            return Ok(pr);
        }
        if let Some(previous) = result_at(tx, scope, seq).await? {
            return Ok(previous);
        }
        if private {
            self.require_pool(tx, scope).await?;
        }
        let prepared = prepared(tx, scope).await?;
        let base = s(plan, "baseSha");
        if prepared["baseSha"] != base
            || prepared["defaultBranch"] != plan["defaultBranch"]
            || plan["branch"] != branch(scope, &prepared)
        {
            return Err(invalid(
                "the private worker returned a result for another prepared workspace",
            ));
        }
        let operations = writes(tx, scope, true).await?;
        let count = operations.len();
        let files = last_files(operations);
        let revision = revision(base, &files)?;
        if result.get("revision").is_some_and(|r| r != &revision) {
            return Err(invalid(
                "the private worker tested another workspace revision than the run recorded",
            ));
        }
        if let Some(given) = plan["files"].as_array()
            && (given != &files || result.get("revision").is_none())
        {
            return Err(invalid(
                "the private worker did not report the revision of the recorded files it was given",
            ));
        }
        if result["status"] == "unchanged" {
            if plan["requireChange"] != true
                || run["repository_change_required"] != true
                || !plan["files"].is_array()
            {
                return Err(invalid(
                    "the private worker reported an unchanged publication the run did not ask it to judge",
                ));
            }
            let facts =
                json!({"revision":revision,"baseSha":base,"operations":count,"paths":files.len()});
            return unchanged(tx, scope, &run, seq, facts, input["correct"] == true).await;
        }
        let repo = repository(tx, &run).await?;
        if repo.is_null() {
            return Err(invalid("the task has no repository"));
        }
        let previous_repair = event(tx, scope, "TEST_REPAIR_REQUESTED", None).await?;
        Publication {
            scope,
            run: &run,
            repo: &repo,
            plan,
            result,
            prepared: &prepared,
            previous_repair: &previous_repair,
            revision: &revision,
            seq,
            private,
        }
        .record(tx)
        .await
    }
}
