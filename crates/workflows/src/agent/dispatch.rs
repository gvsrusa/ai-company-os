use super::{
    Run, Step,
    activity::{Failure, call},
    policy::s,
    window,
};
use serde_json::{Value, json};
use std::time::Duration;

impl Run<'_> {
    async fn job(&self, seq: i64, kind: &str, input: Value) -> Result<Value, Failure> {
        call(
            self.wf,
            "poolJob",
            json!({"token":self.token,"seq":seq,"kind":kind,"input":input}),
        )
        .await
    }
    async fn pool_prepare(&self, seq: i64) -> Result<Value, Failure> {
        let input = call(self.wf, "poolWorkspacePlan", json!({"token":self.token})).await?;
        self.job(seq, "prepare_workspace", input).await
    }
    pub(super) async fn prepare(&mut self) -> Result<(), Failure> {
        let seq = self.reserve(1);
        if self.pool() {
            let result = self.pool_prepare(seq).await?;
            call(
                self.wf,
                "poolWorkspacePrepared",
                json!({"token":self.token,"seq":seq,"result":result}),
            )
            .await?;
        } else {
            call(
                self.wf,
                "prepareWorkspace",
                json!({"token":self.token,"seq":seq}),
            )
            .await?;
        }
        Ok(())
    }

    pub(super) async fn publish(&mut self, repair: bool, correct: bool) -> Result<Value, Failure> {
        let seq = self.reserve(2);
        self.decision_seq = self.fence.then_some(seq + 1);
        let mut input = json!({"token":self.token,"taskTitle":self.context["taskTitle"]});
        if self.fence || !self.pool() {
            input["seq"] = json!(seq)
        }
        if repair {
            input["repair"] = json!(true)
        }
        if correct {
            input["correct"] = json!(true)
        }
        if !self.pool() {
            return call(self.wf, "publishChanges", input).await;
        }
        let plan = call(self.wf, "poolPublishPlan", input).await?;
        if plan.get("existing").is_some() {
            return Ok(json!({"url":plan["existing"]["url"],"testsPassed":null}));
        }
        if plan.get("nothing").is_some() {
            return Ok(Value::Null);
        }
        if ["repair", "withheld", "unchanged"]
            .iter()
            .any(|k| plan.get(*k).is_some())
        {
            return Ok(plan);
        }
        let mut result = self.job(seq, "publish", plan["publish"].clone()).await?;
        if result["status"] == "lost" {
            self.pool_prepare(seq).await?;
            result = self.job(seq, "publish", plan["publish"].clone()).await?;
        }
        let mut record =
            json!({"token":self.token,"seq":seq,"plan":plan["publish"],"result":result});
        if correct {
            record["correct"] = json!(true)
        }
        call(self.wf, "poolPublishRecord", record).await
    }

    pub(super) async fn tool(&mut self, call_data: &Value) -> Result<(i64, Value), Failure> {
        let seq = self.reserve(3);
        let mut input = json!({"token":self.token,"seq":seq,"call":call_data,"effectiveTools":self.context["effectiveTools"]});
        // Cowork 14e: on a session turn, `ask_person` asks the person and a high-risk call waits
        // for their decision first (only histories that recorded the session patch get here).
        if self.session["turnId"].is_string() {
            if self.is_question(call_data) {
                return Ok((seq, self.question(seq, call_data).await?));
            }
            if let Some(decision) = self.permission(seq, call_data).await? {
                input["decision"] = decision;
            }
        }
        let item = call(self.wf, "runTool", input).await?;
        let Some(delegate) = item.get("delegate").filter(|v| !v.is_null()) else {
            return Ok((seq, item));
        };
        let kind = if delegate["name"] == "run_tests" {
            "run_tests"
        } else {
            "workspace_tool"
        };
        let mut result = self.job(seq, kind, delegate.clone()).await?;
        if result["status"] == "lost" && self.pool() {
            let mut recovered = false;
            if self.wf.patched("pool-same-worker-recovery-v1") {
                let plan = call(
                    self.wf,
                    "poolRecoveryPlan",
                    json!({"token":self.token,"seq":seq,"delegate":delegate}),
                )
                .await?;
                if plan.get("legacy").is_none() {
                    result = self.job(seq, kind, plan["recovery"].clone()).await?;
                    recovered = true
                }
            }
            if !recovered {
                self.pool_prepare(seq).await?;
                result = self.job(seq, kind, delegate.clone()).await?;
            }
        }
        let record=call(self.wf,"poolToolRecord",json!({"token":self.token,"seq":seq,"name":delegate["name"],"arguments":delegate["arguments"],"result":result})).await?;
        Ok((seq, record))
    }

    pub(super) async fn model(&self, seq: i64) -> Result<Step, Failure> {
        let tools = &self.context["tools"];
        if !self.pool() {
            let mut input = json!({"token":self.token,"seq":seq,"routeIndex":self.route,"messages":[],"tools":tools,"usage":self.usage});
            if self.bounded {
                input["window"] = json!({"messages":999999999,"fullMessages":999999999,"bytes":999999999999999i64,"fullBytes":999999999999999i64,"shortenedTurns":999999999,"omittedTurns":999999999});
                let w = window::model_window(
                    &self.messages,
                    self.pinned,
                    &self.keep,
                    window::bytes(&input) + 256,
                    window::HOSTED,
                    usize::MAX,
                    true,
                );
                if w.bytes > window::HOSTED {
                    return Err(too_large(
                        format!(
                            "model_input_too_large: the smallest conversation this model step can send (the instructions, the run brief, any repair request and the latest turn) makes the model request {} bytes, more than its limit of {} bytes; nothing was sent to the model",
                            w.bytes,
                            window::HOSTED
                        ),
                        w.bytes,
                        window::HOSTED,
                        w.messages.len(),
                    ));
                }
                input["window"] = w.record();
                input["messages"] = Value::Array(w.messages);
            } else {
                input["messages"] = json!(self.messages)
            }
            return call(self.wf, "modelStep", input).await;
        }
        let mut plan_input = json!({"token":self.token,"seq":seq,"routeIndex":self.route,"messages":self.messages.len(),"usage":self.usage});
        if self.bounded {
            let w = window::model_window(&self.messages, self.pinned, &self.keep, 2, 0, 0, false);
            plan_input["window"] = json!({"payloadBytes":w.bytes-2+window::bytes(tools)-2,"messages":w.messages.len()});
        }
        for attempt in 1..=3 {
            plan_input["attempt"] = json!(attempt);
            let plan = call(self.wf, "poolStepPlan", plan_input.clone()).await?;
            if let Some(large) = plan.get("tooLarge").filter(|v| v.is_object()) {
                let mut err = Failure::new("ModelJobTooLarge", s(large, "reason").to_owned());
                let mut info = large.clone();
                info.as_object_mut().unwrap().remove("reason");
                err.info = Some(Box::new(info));
                return Err(err);
            }
            let mut target = &plan;
            let mut next = Value::Null;
            for number in 1..=2 {
                let mut input = json!({"tenantId":plan["tenantId"],"runId":plan["runId"],"route":target["route"],"endpoint":target["endpoint"],"messages":[],"tools":tools});
                if let Some(value) = plan.get("maxOutputTokens").filter(|v| v.is_number()) {
                    input["maxOutputTokens"] = value.clone()
                }
                if self.bounded {
                    let w = window::model_window(
                        &self.messages,
                        self.pinned,
                        &self.keep,
                        window::bytes(&input),
                        window::POOL,
                        500,
                        false,
                    );
                    if w.bytes > window::POOL || w.messages.len() > 500 {
                        return Err(too_large(
                            format!(
                                "model_job_too_large: the smallest conversation this model step can send on {} makes the private worker job {} bytes, more than its limit of {} bytes; nothing was sent to the model",
                                s(target, "route"),
                                w.bytes,
                                window::POOL
                            ),
                            w.bytes,
                            window::POOL,
                            w.messages.len(),
                        ));
                    }
                    input["messages"] = Value::Array(w.messages)
                } else {
                    input["messages"] = json!(self.messages)
                }
                let outcome = self.job(seq, "model_step", input).await?;
                next=call(self.wf,"poolStepRecord",json!({"token":self.token,"seq":seq,"attempt":attempt,"call":number,"route":target["route"],"routeIndex":target["routeIndex"],"outcome":outcome,"usage":self.usage})).await?;
                if next.get("fallback").is_none() {
                    break;
                }
                target = &next["fallback"];
            }
            if let Some(done) = next.get("done") {
                return Ok(done.clone());
            }
            let reason = next["retry"].as_str().unwrap_or("no model result");
            if attempt == 3 {
                return Err(Failure::new(
                    "ModelUnavailable",
                    format!("the model stayed unavailable after {attempt} attempts: {reason}"),
                ));
            }
            let backoff = 2000u64 << (attempt - 1);
            if self
                .deadline
                .is_some_and(|d| self.now() + backoff as i64 >= d)
            {
                return Err(Failure::new(
                    "RunDeadlinePassed",
                    format!(
                        "run_deadline_passed: the next attempt would start after the run's time limit ({reason})"
                    ),
                ));
            }
            if matches!(
                self.wf.timer(Duration::from_millis(backoff)).await,
                temporalio_sdk::TimerResult::Cancelled
            ) {
                return Err(Failure {
                    kind: String::new(),
                    message: "cancelled".into(),
                    cancelled: true,
                    info: None,
                });
            }
        }
        unreachable!()
    }
}
fn too_large(reason: String, bytes: usize, limit: usize, messages: usize) -> Failure {
    Failure {
        kind: "ModelJobTooLarge".into(),
        message: reason,
        cancelled: false,
        info: Some(Box::new(
            json!({"bytes":bytes,"limitBytes":limit,"messages":messages}),
        )),
    }
}
