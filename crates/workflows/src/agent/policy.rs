use serde::Serialize;
use serde_json::{Value, json};

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Usage {
    pub steps: i64,
    pub tool_calls: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub cost_micros: i64,
}
impl Usage {
    pub fn charge(&mut self, res: &Value) {
        self.steps += 1;
        self.prompt_tokens += res["promptTokens"].as_i64().unwrap_or(0);
        self.completion_tokens += res["completionTokens"].as_i64().unwrap_or(0);
        self.cost_micros += res["costMicros"].as_i64().unwrap_or(0);
    }
    pub fn tokens(&self) -> i64 {
        self.prompt_tokens + self.completion_tokens
    }
    pub fn exhausted(&self, limits: &Value, elapsed: i64) -> Option<String> {
        if elapsed >= n(limits, "maxDurationSeconds") * 1000 {
            return Some(duration(limits));
        }
        if self.tokens() >= n(limits, "maxTotalTokens") {
            return Some(format!(
                "token limit of {} reached",
                limits["maxTotalTokens"]
            ));
        }
        if self.cost_micros > 0
            && limits["maxCostMicros"]
                .as_i64()
                .is_some_and(|x| self.cost_micros >= x)
        {
            return Some(format!(
                "cost limit of {} micro-dollars reached",
                limits["maxCostMicros"]
            ));
        }
        if self.steps >= n(limits, "maxSteps") {
            return Some(format!("step limit of {} reached", limits["maxSteps"]));
        }
        None
    }
    pub fn tool_limit(&self, limits: &Value) -> Option<String> {
        (self.tool_calls >= n(limits, "maxToolCalls"))
            .then(|| format!("tool-call limit of {} reached", limits["maxToolCalls"]))
    }
}
pub(super) fn duration(limits: &Value) -> String {
    format!(
        "duration limit of {}s reached",
        limits["maxDurationSeconds"]
    )
}
pub(super) fn n(value: &Value, key: &str) -> i64 {
    value[key].as_i64().unwrap_or(0)
}
pub(super) fn s<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}
pub(super) fn incomplete(res: &Value, tool_count: usize) -> Option<(&'static str, Value)> {
    let reason = res["finishReason"].as_str();
    let (patch, kind, detail) = match reason {
        Some("content_filter") => (
            "provider-content-filter-v1",
            "filtered",
            format!(
                "content_filtered: the model provider stopped the answer with its content filter (finish reason \"content_filter\"); {}",
                if tool_count > 0 {
                    "none of its tool calls ran and nothing was published"
                } else {
                    "nothing was published"
                }
            ),
        ),
        Some("length") => (
            "incomplete-model-answer-v1",
            "truncated",
            format!(
                "incomplete_model_answer: the model stopped at its output limit (finish reason \"length\") {}",
                if tool_count > 0 {
                    "in the middle of a tool call; none of its tool calls ran and nothing was published"
                } else {
                    "before finishing its answer; nothing was published"
                }
            ),
        ),
        _ if s(res, "content").trim().is_empty() && tool_count == 0 => (
            "incomplete-model-answer-v1",
            "empty",
            format!(
                "incomplete_model_answer: the model returned neither an answer nor a tool call{}; nothing was published",
                reason
                    .filter(|x| !x.is_empty())
                    .map(|s| format!(" (finish reason \"{s}\")"))
                    .unwrap_or_default()
            ),
        ),
        _ => return None,
    };
    Some((
        patch,
        json!({"reason":detail,"incomplete":{"kind":kind,"finishReason":reason}}),
    ))
}
pub(super) fn ambiguous(calls: &[Value]) -> Option<Value> {
    let mut groups: Vec<(&str, Vec<usize>)> = vec![];
    for (i, c) in calls.iter().enumerate() {
        let id = s(c, "id");
        if let Some(g) = groups.iter_mut().find(|g| g.0 == id) {
            g.1.push(i + 1)
        } else {
            groups.push((id, vec![i + 1]))
        }
    }
    let positions: Vec<_> = groups
        .into_iter()
        .filter(|g| g.1.len() > 1)
        .take(32)
        .map(|g| g.1.into_iter().take(32).collect::<Vec<_>>())
        .collect();
    if positions.is_empty() {
        return None;
    }
    let what = positions
        .iter()
        .map(|g| {
            let mut nums = g.iter().map(usize::to_string).collect::<Vec<_>>();
            let last = nums.pop().unwrap_or_default();
            format!("calls {} and {last}", nums.join(", "))
        })
        .collect::<Vec<_>>()
        .join("; ");
    let count = calls.len();
    Some(
        json!({"reason":format!("ambiguous_tool_batch: the model's answer gave more than one of its {count} tool calls the same call ID ({what}), so their results could not be told apart; none of its tool calls ran and nothing was published"),"ambiguousToolCalls":{"calls":count,"positions":positions}}),
    )
}
