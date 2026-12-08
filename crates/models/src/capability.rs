//! Capability registry and family adapters (ADR-0225, Cowork 08).
//!
//! A model route names a provider family and a model. Each family with an adapter declares its wire
//! protocol, the adapter revision (the same identifier the run worker records on its calls) and the
//! operations a qualification call can exercise. A qualification call uses the same request
//! serializer and response decoder as run calls, so what it proves is what a run would send and
//! read. Families without an adapter are tracked as separate entries and qualify nothing.
use crate::{Provider, response, serialize_request, spend};
use serde_json::{Value, json};

/// One family with an adapter in this build.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Family {
    pub provider: Provider,
    /// The route prefix (`ollama`, `openai-compatible`).
    pub prefix: &'static str,
    /// Wire protocol of the adapter.
    pub protocol: &'static str,
    /// Adapter revision. A change invalidates every qualification made with the previous one.
    pub adapter: &'static str,
    /// Where calls of this family go: a private server of the deployment, or a configured endpoint.
    pub location: &'static str,
}

pub const OLLAMA: Family = Family {
    provider: Provider::Ollama,
    prefix: "ollama",
    protocol: "ollama-chat",
    adapter: "ollama-chat@1",
    location: "privateLocal",
};
pub const COMPATIBLE: Family = Family {
    provider: Provider::Compatible,
    prefix: "openai-compatible",
    protocol: "openai-chat-completions",
    adapter: "openai-compatible-chat@1",
    location: "configuredEndpoint",
};

/// Families tracked as separate entries without an adapter in this build: nothing is sent to them
/// and nothing about them is qualified. Each needs its own adapter and its own evidence.
pub const TRACKED: [(&str, &str); 4] = [
    (
        "gateway",
        "Model gateways (one credential, many upstream providers)",
    ),
    (
        "otherPrivateLocal",
        "Private local servers other than Ollama's native API",
    ),
    (
        "nativeCloud",
        "Native cloud protocols that are not OpenAI-compatible",
    ),
    (
        "multimodal",
        "Image, audio and file inputs or outputs on any family",
    ),
];

/// The family a route belongs to, by its provider prefix; None for a family without an adapter.
pub fn family(route: &str) -> Option<Family> {
    match route.split_once(':')?.0 {
        "ollama" => Some(OLLAMA),
        "openai-compatible" => Some(COMPATIBLE),
        _ => None,
    }
}

/// The model name the provider receives for a route of a family.
pub fn model_name(route: &str) -> Option<&str> {
    let (provider, rest) = route.split_once(':')?;
    let model = match provider {
        "ollama" => rest,
        "openai-compatible" => rest.split_once(':')?.1,
        _ => return None,
    };
    (!model.is_empty()).then_some(model)
}

/// One operation a qualification observes. Each is qualified on its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Operation {
    /// A bounded text completion.
    Chat,
    /// A completion that must answer with one well-formed call of a declared tool.
    ToolCall,
    /// A text completion over an image input. No adapter sends images yet.
    ImageInput,
}
pub const OPERATIONS: [Operation; 3] =
    [Operation::Chat, Operation::ToolCall, Operation::ImageInput];

impl Operation {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "chat" => Some(Self::Chat),
            "toolCall" => Some(Self::ToolCall),
            "imageInput" => Some(Self::ImageInput),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Chat => "chat",
            Self::ToolCall => "toolCall",
            Self::ImageInput => "imageInput",
        }
    }
    /// The input modality the operation needs beyond text, if any.
    pub fn modality(self) -> &'static str {
        match self {
            Self::ImageInput => "image",
            _ => "text",
        }
    }
    /// Whether the family's adapter can send this operation at all.
    pub fn sendable(self) -> bool {
        !matches!(self, Self::ImageInput)
    }
}

/// Output ceiling of every qualification call, sent to the provider as its bound.
pub const OUTPUT_BOUND: u32 = 64;
/// The tool a tool-call qualification asks for.
pub const PROBE_TOOL: &str = "record_answer";

fn probe_input(model: &str, op: Operation) -> Value {
    let system = json!({"role":"system","content":"You are checking a model connection. Follow the instruction exactly and keep the answer short."});
    match op {
        Operation::ToolCall => json!({
            "model": model,
            "messages": [system, {"role":"user","content":"Call the record_answer tool with the answer \"ready\". Do not answer in text."}],
            "tools": [{"name":PROBE_TOOL,"description":"Records a one-word answer.",
                "parameters":{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"],"additionalProperties":false}}],
            "maxOutputTokens": OUTPUT_BOUND,
        }),
        _ => json!({
            "model": model,
            "messages": [system, {"role":"user","content":"Reply with the single word: ready"}],
            "tools": [],
            "maxOutputTokens": OUTPUT_BOUND,
        }),
    }
}

/// The exact request body of a qualification call, or None when the adapter cannot send the
/// operation. `store` is the endpoint's acknowledged retention setting, as for run calls.
pub fn probe_body(family: Family, model: &str, op: Operation, store: bool) -> Option<String> {
    if !op.sendable() {
        return None;
    }
    serialize_request(family.provider, &probe_input(model, op).to_string(), store).ok()
}

/// The prompt-token bound of a qualification body, by the worker's framing rule.
pub fn prompt_bound(model: &str, op: Operation) -> u64 {
    let input = probe_input(model, op);
    let messages = input["messages"].as_array().map_or(0, Vec::len) as f64;
    let tools = input["tools"].as_array().map_or(0, Vec::len) as f64;
    let bytes = input["messages"].to_string().len() + input["tools"].to_string().len();
    spend::input_ceiling(bytes, messages, tools).ceil() as u64
}

/// The most a qualification call can be charged, in integer microdollars, at the configured
/// per-1k-token rates. Zero for a zero-priced or local route.
pub fn max_charge(model: &str, op: Operation, prompt_rate: u64, completion_rate: u64) -> u64 {
    let micros = spend::reservation(
        prompt_bound(model, op).into(),
        u64::from(OUTPUT_BOUND).into(),
        prompt_rate.into(),
        completion_rate.into(),
    );
    u64::try_from(micros).unwrap_or(u64::MAX)
}

/// What one answered qualification call proves.
#[derive(Debug, PartialEq, Eq)]
pub enum Verdict {
    /// The operation was observed. Token counts are as the provider reported them.
    Qualified {
        prompt: Option<u64>,
        completion: Option<u64>,
        tool_call: bool,
    },
    /// The call was answered but does not prove the operation. `usage` holds reported counts.
    Failed {
        code: &'static str,
        reason: String,
        usage: Option<(u64, u64)>,
    },
}

fn tokens(v: &Value) -> Option<u64> {
    v.as_f64()
        .filter(|n| n.fract() == 0.0 && *n >= 0.0)
        .map(|n| n as u64)
}

/// Judges a successful (2xx) answer body with the run decoder. A priced route needs reported usage.
pub fn evaluate(family: Family, op: Operation, body: &str, priced: bool) -> Verdict {
    let decoded = match response::decode(family.provider, body, priced) {
        Ok(raw) => raw,
        Err(response::Failure::Model(message, _)) => {
            return Verdict::Failed {
                code: if message.contains("usage") {
                    "usage_unreported"
                } else {
                    "no_answer"
                },
                reason: message.to_owned(),
                usage: None,
            };
        }
        Err(_) => {
            return Verdict::Failed {
                code: "malformed",
                reason: "The answer is not a response in the family's format.".into(),
                usage: None,
            };
        }
    };
    let reply: Value = serde_json::from_str(&decoded).unwrap_or(Value::Null);
    let reported = reply["usageReported"] != json!(false);
    let usage = reported
        .then(|| {
            Some((
                tokens(&reply["promptTokens"])?,
                tokens(&reply["completionTokens"])?,
            ))
        })
        .flatten();
    let calls = reply["toolCalls"].as_array().cloned().unwrap_or_default();
    match op {
        Operation::ToolCall => {
            let ok = calls.iter().any(|c| {
                c["name"] == PROBE_TOOL
                    && c.get("invalid").is_none()
                    && c["arguments"]["answer"].is_string()
            });
            if !ok {
                return Verdict::Failed {
                    code: "no_tool_call",
                    reason: if calls.is_empty() {
                        "The model answered without calling the declared tool.".into()
                    } else {
                        "The model called a tool, but not the declared tool with valid arguments."
                            .into()
                    },
                    usage,
                };
            }
        }
        _ => {
            let text = reply["content"].as_str().unwrap_or("").trim().to_owned();
            if text.is_empty() && calls.is_empty() {
                return Verdict::Failed {
                    code: "empty_answer",
                    reason: "The model returned an empty answer.".into(),
                    usage,
                };
            }
        }
    }
    Verdict::Qualified {
        prompt: usage.map(|u| u.0),
        completion: usage.map(|u| u.1),
        tool_call: !calls.is_empty(),
    }
}

/// The charge of an answered call at the configured rates, rounded up to whole microdollars.
pub fn settled(prompt: u64, completion: u64, prompt_rate: u64, completion_rate: u64) -> u64 {
    spend::call_cost(
        prompt as f64,
        completion as f64,
        prompt_rate as f64,
        completion_rate as f64,
    ) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn families_by_route() {
        assert_eq!(family("ollama:qwen3:4b"), Some(OLLAMA));
        assert_eq!(family("openai-compatible:acme:gpt-4o"), Some(COMPATIBLE));
        assert_eq!(family("anthropic:claude"), None);
        assert_eq!(model_name("ollama:qwen3:4b"), Some("qwen3:4b"));
        assert_eq!(
            model_name("openai-compatible:acme:org/model:v1"),
            Some("org/model:v1")
        );
        assert_eq!(model_name("openai-compatible:acme"), None);
        // The adapter identifiers are the ones run calls record.
        assert_eq!(OLLAMA.adapter, "ollama-chat@1");
        assert_eq!(COMPATIBLE.adapter, "openai-compatible-chat@1");
    }

    #[test]
    fn bodies_use_the_run_serializer() {
        let body: Value =
            serde_json::from_str(&probe_body(COMPATIBLE, "m", Operation::ToolCall, false).unwrap())
                .unwrap();
        assert_eq!(body["model"], "m");
        assert_eq!(body["max_tokens"], OUTPUT_BOUND);
        assert_eq!(body["tools"][0]["function"]["name"], PROBE_TOOL);
        assert!(body.get("store").is_none());
        let stored: Value =
            serde_json::from_str(&probe_body(COMPATIBLE, "m", Operation::Chat, true).unwrap())
                .unwrap();
        assert_eq!(stored["store"], true);
        assert!(stored.get("tools").is_none());
        let ollama: Value =
            serde_json::from_str(&probe_body(OLLAMA, "q", Operation::Chat, true).unwrap()).unwrap();
        assert!(ollama.get("store").is_none());
        assert_eq!(ollama["options"]["num_predict"], OUTPUT_BOUND);
        assert!(probe_body(OLLAMA, "q", Operation::ImageInput, false).is_none());
    }

    #[test]
    fn maximum_charge_is_integer_and_bounded() {
        assert_eq!(max_charge("m", Operation::Chat, 0, 0), 0);
        let bound = prompt_bound("m", Operation::Chat);
        assert!(bound > 256);
        assert_eq!(
            max_charge("m", Operation::Chat, 1000, 1000),
            bound + u64::from(OUTPUT_BOUND)
        );
        assert!(
            max_charge("m", Operation::ToolCall, 1000, 0)
                > max_charge("m", Operation::Chat, 1000, 0)
        );
        assert_eq!(settled(10, 5, 1000, 2000), 20);
        assert_eq!(settled(1, 0, 1, 0), 1);
    }

    #[test]
    fn verdicts() {
        let text = r#"{"id":"r1","choices":[{"message":{"content":"ready"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":1}}"#;
        assert_eq!(
            evaluate(COMPATIBLE, Operation::Chat, text, true),
            Verdict::Qualified {
                prompt: Some(12),
                completion: Some(1),
                tool_call: false
            }
        );
        // Text is not a tool call.
        assert!(matches!(
            evaluate(COMPATIBLE, Operation::ToolCall, text, true),
            Verdict::Failed {
                code: "no_tool_call",
                usage: Some((12, 1)),
                ..
            }
        ));
        let call = r#"{"choices":[{"message":{"content":null,"tool_calls":[{"id":"c","type":"function","function":{"name":"record_answer","arguments":"{\"answer\":\"ready\"}"}}]}}],"usage":{"prompt_tokens":3,"completion_tokens":4}}"#;
        assert!(matches!(
            evaluate(COMPATIBLE, Operation::ToolCall, call, true),
            Verdict::Qualified {
                tool_call: true,
                ..
            }
        ));
        let bad_args = call.replace(r#"{\"answer\":\"ready\"}"#, "[1]");
        assert!(matches!(
            evaluate(COMPATIBLE, Operation::ToolCall, &bad_args, false),
            Verdict::Failed {
                code: "no_tool_call",
                ..
            }
        ));
        // A priced route without usage cannot settle.
        let no_usage = r#"{"choices":[{"message":{"content":"ready"}}]}"#;
        assert!(matches!(
            evaluate(COMPATIBLE, Operation::Chat, no_usage, true),
            Verdict::Failed {
                code: "usage_unreported",
                ..
            }
        ));
        assert!(matches!(
            evaluate(COMPATIBLE, Operation::Chat, no_usage, false),
            Verdict::Qualified { prompt: None, .. }
        ));
        let ollama = r#"{"message":{"role":"assistant","content":"ready"},"done_reason":"stop","prompt_eval_count":20,"eval_count":2}"#;
        assert_eq!(
            evaluate(OLLAMA, Operation::Chat, ollama, false),
            Verdict::Qualified {
                prompt: Some(20),
                completion: Some(2),
                tool_call: false
            }
        );
        assert!(matches!(
            evaluate(OLLAMA, Operation::Chat, "not json", false),
            Verdict::Failed {
                code: "malformed",
                ..
            }
        ));
        assert!(matches!(
            evaluate(
                OLLAMA,
                Operation::Chat,
                r#"{"message":{"content":"  "}}"#,
                false
            ),
            Verdict::Failed {
                code: "empty_answer",
                ..
            }
        ));
    }
}
