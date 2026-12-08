//! Agent-run orchestration. Temporal activities own all external effects.
mod activity;
mod dispatch;
mod policy;
mod session;
mod streak;
mod window;

use activity::{Failure, call, start};
use policy::{Usage, n, s};
use serde_json::{Value, json};
use std::time::UNIX_EPOCH;
use temporalio_macros::{workflow, workflow_methods};
use temporalio_sdk::{WorkflowContext, WorkflowResult, WorkflowTermination};

#[workflow]
#[derive(Default)]
pub struct AgentRun;
type Step = Value;
const FENCE: &str = "run-deadline-and-cancel-fence-v1";
/// Histories from before this patch closed a run cancelled during startRun without finishing it.
const START_CANCEL: &str = "finish-run-cancelled-before-start-v1";

#[workflow_methods]
impl AgentRun {
    #[run(name = "agentRun")]
    pub async fn run(wf: &mut WorkflowContext<Self>, token: String) -> WorkflowResult<String> {
        let context = match start(wf, &token).await {
            Ok(value) => value,
            Err(e) => {
                if e.cancelled {
                    // Cancelled before startRun ran: record the run as cancelled (finishRun runs
                    // on its own cancellation token), or it would stay queued forever.
                    if wf.patched(START_CANCEL) {
                        finish(
                            wf,
                            &token,
                            2,
                            "cancelled",
                            &Usage::default(),
                            json!({"reason":"cancelled by a person"}),
                        )
                        .await?;
                    }
                    return Err(WorkflowTermination::cancelled());
                }
                let cancelled = e.kind == "RunCancelRequested" && wf.patched(FENCE);
                let outcome = if cancelled { "cancelled" } else { "failed" };
                let reason = if cancelled {
                    "cancelled by a person".into()
                } else {
                    e.reason()
                };
                finish(
                    wf,
                    &token,
                    2,
                    outcome,
                    &Usage::default(),
                    json!({"reason":reason}),
                )
                .await?;
                return Ok(outcome.to_owned());
            }
        };
        if context["terminal"] == true {
            return Ok("already-finished".into());
        }
        let mut run = Run::new(wf, &token, context);
        match run.execute().await {
            Ok(outcome) => Ok(outcome),
            Err(e) => {
                let real_cancel = e.cancelled;
                let (outcome, extra) =
                    if real_cancel || (run.fence && e.kind == "RunCancelRequested") {
                        ("cancelled", json!({"reason":"cancelled by a person"}))
                    } else if e.kind == "ModelJobTooLarge" {
                        ("failed", json!({"reason":e.message,"jobTooLarge":e.info}))
                    } else if run.fence && (e.kind == "RunDeadlinePassed" || run.expired()) {
                        (
                            "budget_exhausted",
                            json!({"reason":policy::duration(&run.context["limits"])}),
                        )
                    } else if e.kind == "ProjectSpendLimitExceeded" {
                        ("budget_exhausted", json!({"reason":e.message}))
                    } else {
                        ("failed", json!({"reason":e.reason()}))
                    };
                finish(wf, &token, run.seq, outcome, &run.usage, extra).await?;
                if real_cancel {
                    Err(WorkflowTermination::cancelled())
                } else {
                    Ok(outcome.to_string())
                }
            }
        }
    }
}

async fn finish(
    wf: &WorkflowContext<AgentRun>,
    token: &str,
    seq: i64,
    outcome: &str,
    usage: &Usage,
    extra: Value,
) -> Result<(), Failure> {
    let mut v = json!({"token":token,"seq":seq,"outcome":outcome,"usage":usage});
    if let Value::Object(o) = extra {
        v.as_object_mut().unwrap().extend(o)
    }
    call(wf, "finishRun", v).await.map(|_| ())
}
impl From<Failure> for WorkflowTermination {
    fn from(e: Failure) -> Self {
        if e.cancelled {
            Self::cancelled()
        } else {
            temporalio_common::error::ApplicationFailure::new(e.reason()).into()
        }
    }
}

struct Run<'a> {
    wf: &'a WorkflowContext<AgentRun>,
    token: &'a str,
    context: Value,
    usage: Usage,
    messages: Vec<Value>,
    pinned: usize,
    keep: Vec<usize>,
    route: i64,
    seq: i64,
    started: i64,
    deadline: Option<i64>,
    decision_seq: Option<i64>,
    fence: bool,
    bounded: bool,
    refusals: bool,
    reads: bool,
    cycles: bool,
    require_change: bool,
    corrected: bool,
    repair: Option<String>,
    streaks: streak::Streaks,
    /// The session turn this run belongs to (`null` otherwise), see [`session`].
    session: Value,
    /// Whether this run fetches interjections at its model-step boundaries.
    interjections: bool,
    /// Interjections already added to the conversation (each is included once).
    included: Vec<String>,
    /// Fetched interjections waiting for their step's acknowledgement.
    notes: Vec<Value>,
}
fn now(wf: &WorkflowContext<AgentRun>) -> i64 {
    wf.workflow_time()
        .and_then(|v| v.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i64)
}
impl<'a> Run<'a> {
    fn new(wf: &'a WorkflowContext<AgentRun>, token: &'a str, context: Value) -> Self {
        let started = now(wf);
        let fence = wf.patched(FENCE);
        let deadline = fence.then(|| {
            context["deadlineAt"]
                .as_i64()
                .unwrap_or(started + n(&context["limits"], "maxDurationSeconds") * 1000)
        });
        let bounded = wf.patched(if context["pool"].is_null() {
            "hosted-bounded-model-window-v1"
        } else {
            "pool-bounded-model-window-v1"
        });
        let refusals = wf.patched("repeated-tool-refusal-v1");
        let reads = wf.patched("repeated-workspace-read-v1");
        let cycles = wf.patched("workspace-read-cycle-v1");
        let require_change =
            context["requireChange"] == true && wf.patched("required-repository-change-v1");
        let seq = n(&context, "nextSeq");
        let messages = context["messages"].as_array().cloned().unwrap_or_default();
        Self {
            wf,
            token,
            context,
            usage: Usage::default(),
            pinned: messages.len(),
            messages,
            keep: vec![],
            route: 0,
            seq,
            started,
            deadline,
            decision_seq: None,
            fence,
            bounded,
            refusals,
            reads,
            cycles,
            require_change,
            corrected: false,
            repair: None,
            streaks: Default::default(),
            session: Value::Null,
            interjections: false,
            included: vec![],
            notes: vec![],
        }
    }
    fn now(&self) -> i64 {
        now(self.wf)
    }
    fn pool(&self) -> bool {
        !self.context["pool"].is_null()
    }
    fn expired(&self) -> bool {
        self.deadline.is_some_and(|d| self.now() >= d)
    }
    fn exhausted(&self) -> Option<String> {
        let limits = &self.context["limits"];
        let elapsed = self.deadline.map_or(self.now() - self.started, |d| {
            n(limits, "maxDurationSeconds") * 1000 - (d - self.now())
        });
        self.usage.exhausted(limits, elapsed)
    }
    fn reserve(&mut self, slots: i64) -> i64 {
        let previous = self.seq;
        self.seq += slots;
        previous
    }
    async fn finish(&self, outcome: &str, extra: Value) -> Result<String, Failure> {
        finish(self.wf, self.token, self.seq, outcome, &self.usage, extra).await?;
        Ok(outcome.to_string())
    }
    fn correction(&mut self, message: &Value) {
        self.keep.push(self.messages.len());
        self.messages.push(json!({"role":"user","content":message}));
        self.streaks = Default::default()
    }
    fn pr_line(&self, pr: &Value) -> String {
        if pr.is_null() {
            return "\n\nNo files were changed, so no pull request was opened.".into();
        }
        let tests = match pr["testsPassed"].as_bool() {
            Some(true) => "passed",
            Some(false) => "FAILED",
            None => "previously recorded",
        };
        let after = if self.repair.is_some() && !pr["testsPassed"].is_null() {
            " after one repair attempt"
        } else {
            ""
        };
        format!(
            "\n\nPull request: {} (sandbox tests {tests}{after}).",
            s(pr, "url")
        )
    }
    async fn withhold(
        &self,
        output: &str,
        pr: &Value,
        mut extra: Value,
    ) -> Result<String, Failure> {
        let (field, kind, suffix) = if pr.get("withheld").is_some() {
            (
                "withheld",
                "publicationWithheld",
                "The final tests did not pass, so nothing was published: this run publishes only if they pass.",
            )
        } else {
            (
                "unchanged",
                "repositoryChangeMissing",
                "No repository change was made, so nothing was published and the task did not go to review.",
            )
        };
        if let Some(seq) = self.decision_seq {
            extra["decidedBy"] = json!({"kind":kind,"seq":seq})
        }
        extra["output"] = json!(format!("{output}\n\n{suffix}"));
        extra["reason"] = pr[field]["reason"].clone();
        self.finish("failed", extra).await
    }
    async fn stopping(&mut self, outcome: &str, mut extra: Value) -> Result<String, Failure> {
        if let Some(answer) = self.repair.clone().filter(|_| !self.expired()) {
            let reason = extra
                .as_object_mut()
                .and_then(|o| o.remove("reason"))
                .unwrap_or_default();
            let stopped = format!(
                "{answer}\n\nThe repair attempt stopped before the agent finished it ({})",
                reason.as_str().unwrap_or("")
            );
            let pr = self.publish(false, false).await?;
            if pr.get("withheld").is_some() || pr.get("unchanged").is_some() {
                return self.withhold(&format!("{stopped}."), &pr, extra).await;
            }
            extra["output"] = json!(format!(
                "{stopped}; the workspace was published as it stands.{}",
                self.pr_line(&pr)
            ));
            return self.finish("completed_unverified", extra).await;
        }
        self.finish(outcome, extra).await
    }
    async fn execute(&mut self) -> Result<String, Failure> {
        self.session_start().await?;
        if self.context["coding"] == true {
            self.prepare().await?
        }
        loop {
            if let Some(reason) = self.exhausted() {
                return self
                    .stopping("budget_exhausted", json!({"reason":reason}))
                    .await;
            }
            let seq = self.reserve(8);
            self.take_notes().await?;
            let step = match self.model(seq).await {
                Ok(step) => step,
                Err(e) => {
                    // Nothing was sent: the step that would carry the notes never ran.
                    if e.kind == "ModelJobTooLarge" && !self.notes.is_empty() {
                        self.acknowledge_notes(Some(
                            "the model step that would have carried this note could not run",
                        ))
                        .await?;
                    }
                    return Err(e);
                }
            };
            self.acknowledge_notes(None).await?;
            self.route = n(&step, "routeIndex");
            self.usage.charge(&step);
            let calls = step["toolCalls"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            self.messages
                .push(json!({"role":"assistant","content":step["content"],"toolCalls":calls}));
            let limits = &self.context["limits"];
            if self.expired() {
                return self
                    .finish(
                        "budget_exhausted",
                        json!({"reason":policy::duration(limits)}),
                    )
                    .await;
            }
            let used = self.usage.tokens();
            let limit = n(limits, "maxTotalTokens");
            if used > limit && self.wf.patched("post-response-token-limit-v1") {
                let reason = format!(
                    "token_limit_exceeded: the model's answer brought the run to {used} tokens, over its limit of {limit}; none of its tool calls ran and nothing was published"
                );
                let extra = if self.repair.is_some() {
                    json!({"reason":reason})
                } else {
                    json!({"reason":reason,"tokenLimit":{"limit":limit,"used":used}})
                };
                return self.stopping("budget_exhausted", extra).await;
            }
            if let Some((patch, err)) = policy::incomplete(&step, calls.len()) {
                if self.wf.patched(patch) {
                    return self.finish("failed", err).await;
                }
                // A filtered empty answer on histories predating the filter still uses the earlier empty-answer decision.
                if patch == "provider-content-filter-v1"
                    && calls.is_empty()
                    && s(&step, "content").trim().is_empty()
                    && self.wf.patched("incomplete-model-answer-v1")
                {
                    return self.finish("failed",json!({"reason":"incomplete_model_answer: the model returned neither an answer nor a tool call (finish reason \"content_filter\"); nothing was published","incomplete":{"kind":"empty","finishReason":"content_filter"}})).await;
                }
            }
            if let Some(err) = policy::ambiguous(calls)
                && self.wf.patched("unique-tool-call-ids-v1")
            {
                return self.finish("failed", err).await;
            }
            let tool_limit = n(limits, "maxToolCalls");
            let remaining = tool_limit - self.usage.tool_calls;
            let requested = calls.len() as i64;
            if remaining > 0
                && requested > remaining
                && self.wf.patched("tool-batch-fits-allowance-v1")
            {
                return self.stopping("budget_exhausted",json!({"reason":format!("tool_batch_over_allowance: Requested {requested} tool calls with {remaining} remaining. None of them ran; the run's tool-call limit is {tool_limit}"),"oversizedToolBatch":{"requested":requested,"remaining":remaining,"limit":tool_limit}})).await;
            }
            if calls.is_empty() {
                let mut output = step["content"]
                    .as_str()
                    .filter(|v| !v.is_empty())
                    .unwrap_or("(the agent returned no text)")
                    .to_string();
                if self.context["coding"] == true {
                    let allowance =
                        self.exhausted().is_none() && self.usage.tool_limit(limits).is_none();
                    let offer = self.context["testRepair"] == true
                        && self.repair.is_none()
                        && allowance
                        && self.wf.patched("final-test-repair-v1");
                    let correct = self.require_change && !self.corrected && allowance;
                    let pr = self.publish(offer, correct).await?;
                    if let Some(note) = pr.pointer("/repair/message") {
                        self.repair = Some(output);
                        self.correction(note);
                        continue;
                    }
                    if correct
                        && let Some(note) =
                            pr.pointer("/unchanged/correction").filter(|v| !v.is_null())
                    {
                        self.corrected = true;
                        self.correction(note);
                        continue;
                    }
                    if pr.get("withheld").is_some() || pr.get("unchanged").is_some() {
                        return self.withhold(&output, &pr, json!({})).await;
                    }
                    output.push_str(&self.pr_line(&pr));
                }
                return self
                    .finish("completed_unverified", json!({"output":output}))
                    .await;
            }
            let mut batch = Vec::with_capacity(calls.len());
            for request in calls {
                if self.expired() {
                    return self
                        .finish(
                            "budget_exhausted",
                            json!({"reason":policy::duration(&self.context["limits"])}),
                        )
                        .await;
                }
                if let Some(reason) = self.usage.tool_limit(&self.context["limits"]) {
                    return self
                        .stopping("budget_exhausted", json!({"reason":reason}))
                        .await;
                }
                let (seq, result) = self.tool(request).await?;
                self.usage.tool_calls += 1;
                self.messages.push(json!({"role":"tool","toolCallId":request["id"],"name":request["name"],"content":result["content"]}));
                batch.push((seq + 2, result));
            }
            let decision = self
                .streaks
                .observe(&batch, self.refusals, self.reads, self.cycles);
            for message in decision.corrections {
                self.messages.push(json!({"role":"user","content":message}))
            }
            if let Some(mut failure) = decision.failure {
                if self.repair.is_some() && failure.get("repeatedRefusal").is_some() {
                    failure = json!({"reason": failure["reason"]});
                }
                if self.repair.is_none() && failure.get("repeatedRead").is_some() {
                    failure["reason"] =
                        json!(format!("{} Nothing was published.", s(&failure, "reason")))
                }
                return self.stopping("failed", failure).await;
            }
        }
    }
}
