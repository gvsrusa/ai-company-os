//! Cowork 14d/14e on a hosted session turn (ADR-0242 and ADR-0243, Batch 7 addenda).
//!
//! Replay: every path here runs only in histories that recorded [`SESSION`]; older histories
//! replay without the `sessionTurn` activity, the extra tool and the interjection fetches. All
//! inputs come from activity results and workflow time, so a replay rebuilds the same messages and
//! the same requests (their client IDs are derived from the run and the call's sequence).
use super::{
    Run,
    activity::{Failure, call},
};
use crate::hosted::session::{QUESTION_TOOL, question_spec};
use serde_json::{Value, json};
use std::time::Duration;

/// Patch marker of the hosted session-turn wiring (questions, invocation decisions and
/// interjections).
pub(super) const SESSION: &str = "hosted-session-turn-v1";
/// The longest a request waits for a person (a run's own deadline usually ends it sooner).
const ASK_MAX_SECONDS: i64 = 3600;
/// The longest pause between two looks at a pending request.
const POLL_MAX_MS: u64 = 15_000;

fn cancelled() -> Failure {
    Failure {
        kind: String::new(),
        message: "cancelled".into(),
        cancelled: true,
        info: None,
    }
}

impl Run<'_> {
    /// Once, before the first model step: is this run a session turn's? Offers `ask_person` and,
    /// on the hosted runtime, interjections. A failed lookup leaves the run's ordinary behaviour.
    pub(super) async fn session_start(&mut self) -> Result<(), Failure> {
        if !self.wf.patched(SESSION) {
            return Ok(());
        }
        let turn = match call(self.wf, "sessionTurn", json!({"token":self.token})).await {
            Ok(v) => v,
            Err(e) if e.cancelled => return Err(e),
            Err(_) => Value::Null,
        };
        if !turn["turnId"].is_string() {
            return Ok(());
        }
        // Private runtimes keep ordinary queueing until they implement the protocol.
        self.interjections = !self.pool();
        self.session = turn;
        if let Some(tools) = self.context["tools"].as_array_mut() {
            tools.push(question_spec());
        }
        Ok(())
    }

    fn expires_in(&self) -> i64 {
        let left = self
            .deadline
            .map_or(900, |d| (d - self.now()).max(0) / 1000);
        left.clamp(30, ASK_MAX_SECONDS)
    }

    /// Wait durably until a person resolves the request, it expires or its turn ends. Timers
    /// back off to [`POLL_MAX_MS`]; a cancelled run stops waiting.
    async fn await_decision(&self, request: &Value) -> Result<Value, Failure> {
        let mut wait = 1000u64;
        loop {
            let st = call(
                self.wf,
                "sessionDecision",
                json!({"token":self.token,"requestId":request}),
            )
            .await?;
            if st["status"] != "pending" {
                return Ok(st);
            }
            if self.deadline.is_some_and(|d| self.now() + wait as i64 >= d) {
                return Ok(json!({"status":"closed"}));
            }
            if matches!(
                self.wf.timer(Duration::from_millis(wait)).await,
                temporalio_sdk::TimerResult::Cancelled
            ) {
                return Err(cancelled());
            }
            wait = (wait * 2).min(POLL_MAX_MS);
        }
    }

    /// `ask_person`: ask, wait, and return the person's answer as the tool result.
    pub(super) async fn question(&mut self, seq: i64, data: &Value) -> Result<Value, Failure> {
        let asked = call(
            self.wf,
            "sessionQuestion",
            json!({"token":self.token,"seq":seq,"call":data,"expiresInSeconds":self.expires_in()}),
        )
        .await?;
        if let Some(why) = asked["refused"].as_str() {
            return Ok(json!({"allowed":false,
                "content":format!("Refused: {why}. Continue without it.")}));
        }
        let decision = self.await_decision(&asked["requestId"]).await?;
        call(
            self.wf,
            "sessionAnswer",
            json!({"token":self.token,"seq":seq,"call":data,"requestId":asked["requestId"],
                "decision":decision}),
        )
        .await
    }

    /// A high-risk call of a session turn: ask for an invocation decision and wait for it. The
    /// returned decision goes to `runTool`, which consumes an allow immediately before the effect.
    pub(super) async fn permission(
        &self,
        seq: i64,
        data: &Value,
    ) -> Result<Option<Value>, Failure> {
        let gate = call(
            self.wf,
            "sessionGate",
            json!({"token":self.token,"seq":seq,"call":data,"turn":self.session,
                "expiresInSeconds":self.expires_in()}),
        )
        .await?;
        if gate["gate"] != true {
            return Ok(None);
        }
        if let Some(why) = gate.get("refused") {
            return Ok(Some(json!({"status":"refused","reason":why})));
        }
        let decision = self.await_decision(&gate["requestId"]).await?;
        Ok(Some(
            json!({"requestId":gate["requestId"],"status":decision["status"],
            "argumentsDigest":gate["argumentsDigest"],"toolRevision":gate["toolRevision"]}),
        ))
    }

    pub(super) fn is_question(&self, data: &Value) -> bool {
        self.session["turnId"].is_string() && data["name"] == QUESTION_TOOL
    }

    /// At a model-step boundary: fetch the turn's interjections and add each new one, once, to
    /// this step's model input. Acknowledged by [`Run::acknowledge_notes`] after the step.
    pub(super) async fn take_notes(&mut self) -> Result<(), Failure> {
        if !self.interjections {
            return Ok(());
        }
        let fetched = match call(self.wf, "sessionInterjections", json!({"token":self.token})).await
        {
            Ok(v) => v,
            Err(e) if e.cancelled => return Err(e),
            Err(_) => return Ok(()),
        };
        for item in fetched["items"].as_array().into_iter().flatten() {
            let id = item["id"].as_str().unwrap_or_default().to_owned();
            if !self.included.contains(&id) {
                self.included.push(id);
                self.keep.push(self.messages.len());
                self.messages.push(json!({"role":"user","content":format!(
                    "A person in this session added a note to the turn you are working on:\n\n{}",
                    item["body"].as_str().unwrap_or_default())}));
            }
            // Already included but not yet settled (a lost acknowledgement): acknowledge again.
            self.notes.push(item.clone());
        }
        Ok(())
    }

    /// After the step that carried them: acknowledge (`delivered`) or refuse each fetched note.
    pub(super) async fn acknowledge_notes(&mut self, refusal: Option<&str>) -> Result<(), Failure> {
        for item in std::mem::take(&mut self.notes) {
            let mut input = json!({"token":self.token,"id":item["id"],
                "payloadDigest":item["payloadDigest"],
                "outcome":if refusal.is_some() {"rejected"} else {"delivered"}});
            if let Some(r) = refusal {
                input["reason"] = json!(r);
            }
            match call(self.wf, "sessionAcknowledge", input).await {
                Err(e) if e.cancelled => return Err(e),
                // An unsettled note stays fenced by the API; it never moves to another turn.
                _ => {}
            }
        }
        Ok(())
    }
}
