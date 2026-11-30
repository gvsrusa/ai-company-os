//! Decode provider replies without coercing a malformed tool argument into an executable call.
//! Raw JSON preserves argument nesting and UTF-16 strings accepted by the original providers.
use super::Provider;
use aicos_js_json::{Key, is_space, quote_units, units};
use serde::Serialize;
use serde_json::value::RawValue;
use std::collections::{HashMap, HashSet};

type Fields<'a> = HashMap<Key, &'a RawValue>;

fn fields<'a>(raw: Option<&'a RawValue>) -> Fields<'a> {
    raw.and_then(|r| serde_json::from_str(r.get()).ok())
        .unwrap_or_default()
}
fn get<'a>(obj: &Fields<'a>, key: &str) -> Option<&'a RawValue> {
    obj.get(key).copied().filter(|v| v.get() != "null")
}
fn string(raw: Option<&RawValue>) -> Option<Vec<u16>> {
    raw.filter(|v| v.get().starts_with('"'))
        .map(|v| units(v.get()))
}
fn js_trim(s: &[u16]) -> &[u16] {
    let start = s.iter().position(|&u| !is_space(u)).unwrap_or(s.len());
    let len = s[start..]
        .iter()
        .rposition(|&u| !is_space(u))
        .map_or(0, |i| i + 1);
    &s[start..start + len]
}
fn tag_pos(s: &[u16], tag: &[u16]) -> Option<usize> {
    s.windows(tag.len()).position(|w| w == tag)
}
pub fn strip_reasoning(mut text: &[u16]) -> Vec<u16> {
    let open: Vec<_> = "<think>".encode_utf16().collect();
    let close: Vec<_> = "</think>".encode_utf16().collect();
    let mut answer = Vec::new();
    while let Some(start) = tag_pos(text, &open) {
        let inside = &text[start + open.len()..];
        let Some(end) = tag_pos(inside, &close) else {
            break;
        };
        answer.extend_from_slice(&text[..start]);
        text = &inside[end + close.len()..];
    }
    answer.extend_from_slice(text);
    let start = answer
        .windows(close.len())
        .rposition(|w| w == close)
        .map_or(0, |i| i + close.len());
    js_trim(&answer[start..]).to_vec()
}
fn finish(raw: Option<&RawValue>) -> Option<String> {
    let s = string(raw)?;
    let s = String::from_utf16(js_trim(&s)).ok()?.to_lowercase();
    (s.len() <= 40
        && s.as_bytes().first()?.is_ascii_lowercase()
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'))
    .then_some(s)
}
fn response_id(raw: Option<&RawValue>) -> Option<String> {
    let s: String = serde_json::from_str(raw?.get()).ok()?;
    (s.len() <= 200
        && s.as_bytes().first()?.is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b)))
    .then_some(s)
}

#[derive(Debug)]
pub enum Failure {
    Malformed,
    Type(&'static str),
    Model(&'static str, Option<String>),
}
fn raw(s: String) -> Box<RawValue> {
    RawValue::from_string(s).expect("generated valid JSON")
}
#[derive(Serialize)]
struct Call {
    id: Box<RawValue>,
    name: Box<RawValue>,
    arguments: Box<RawValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    invalid: Option<&'static str>,
}

fn arguments(
    provider: Provider,
    value: Option<&RawValue>,
) -> (Box<RawValue>, Option<&'static str>) {
    let s = value.map_or("null", |r| r.get());
    if s.starts_with('{') || (provider == Provider::Ollama && s.starts_with('[')) {
        return (raw(s.to_owned()), None);
    }
    let empty = || raw("{}".to_owned());
    if provider == Provider::Ollama || matches!(s, "null" | "\"\"") {
        return (empty(), None);
    }
    if s.starts_with('"') {
        let parsed = RawValue::from_string(aicos_js_json::json_text(&units(s))).ok();
        match parsed {
            None => return (empty(), Some("the tool-call arguments are not valid JSON")),
            Some(v) if v.get().starts_with('{') => return (v, None),
            _ => {}
        }
    }
    (
        empty(),
        Some("the tool-call arguments are not a JSON object"),
    )
}
fn calls(provider: Provider, raw_calls: Option<&RawValue>) -> Result<Vec<Call>, Failure> {
    let list: Vec<&RawValue> = match raw_calls {
        Some(r) => {
            serde_json::from_str(r.get()).map_err(|_| Failure::Type("raw.map is not a function"))?
        }
        None => return Ok(Vec::new()),
    };
    let mut taken = HashSet::new();
    let mut parsed = Vec::with_capacity(list.len());
    for value in list {
        if value.get() == "null" {
            return Err(Failure::Type(
                "Cannot read properties of null (reading 'id')",
            ));
        }
        let call = fields(Some(value));
        let id = string(get(&call, "id"))
            .filter(|s| !s.is_empty())
            .map(|s| quote_units(&s));
        if let Some(id) = &id {
            taken.insert(id.clone());
        }
        parsed.push((id, fields(get(&call, "function"))));
    }
    Ok(parsed
        .into_iter()
        .enumerate()
        .map(|(index, (id, function))| {
            let id = id.unwrap_or_else(|| {
                let stem = format!("call_{index}");
                let mut candidate = format!("\"{stem}\"");
                let mut suffix = 0;
                while !taken.insert(candidate.clone()) {
                    suffix += 1;
                    candidate = format!("\"{stem}_{suffix}\"");
                }
                candidate
            });
            let (arguments, invalid) = arguments(provider, get(&function, "arguments"));
            Call {
                id: raw(id),
                name: raw(quote_units(
                    &string(get(&function, "name")).unwrap_or_default(),
                )),
                arguments,
                invalid,
            }
        })
        .collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Reply<'a> {
    content: Box<RawValue>,
    tool_calls: Vec<Call>,
    prompt_tokens: &'a RawValue,
    completion_tokens: &'a RawValue,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_nanos: Option<&'a RawValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    usage_reported: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_response_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    finish_reason: Option<String>,
}
fn count(raw: Option<&RawValue>) -> bool {
    raw.and_then(|v| v.get().parse::<f64>().ok())
        .is_some_and(|n| n.is_finite() && n >= 0.0 && n.fract() == 0.0)
}
pub fn decode(provider: Provider, json: &str, priced: bool) -> Result<String, Failure> {
    let body: &RawValue = serde_json::from_str(json).map_err(|_| Failure::Malformed)?;
    let obj = fields(Some(body));
    let zero: &RawValue = serde_json::from_str("0").expect("JSON zero");
    let mut reply = Reply {
        content: raw("\"\"".into()),
        tool_calls: Vec::new(),
        prompt_tokens: zero,
        completion_tokens: zero,
        duration_nanos: None,
        usage_reported: None,
        provider_response_id: None,
        finish_reason: None,
    };
    let message = match provider {
        Provider::Ollama => {
            if body.get() == "null" {
                return Err(Failure::Type(
                    "Cannot read properties of null (reading 'message')",
                ));
            }
            reply.finish_reason = finish(get(&obj, "done_reason"));
            reply.prompt_tokens = get(&obj, "prompt_eval_count").unwrap_or(zero);
            reply.completion_tokens = get(&obj, "eval_count").unwrap_or(zero);
            reply.duration_nanos = Some(get(&obj, "total_duration").unwrap_or(zero));
            fields(get(&obj, "message"))
        }
        Provider::Compatible => {
            reply.provider_response_id = response_id(get(&obj, "id"));
            let choices = get(&obj, "choices");
            let first = match choices {
                Some(r) if r.get().starts_with('[') => {
                    serde_json::from_str::<Vec<&RawValue>>(r.get())
                        .unwrap_or_default()
                        .first()
                        .copied()
                }
                _ => get(&fields(choices), "0"),
            };
            let choice = fields(first);
            reply.finish_reason = finish(get(&choice, "finish_reason"));
            let msg = get(&choice, "message")
                .filter(|m| {
                    !matches!(m.get(), "false" | "\"\"") && m.get().parse::<f64>() != Ok(0.0)
                })
                .ok_or_else(|| {
                    Failure::Model(
                        "model endpoint returned no choice",
                        reply.provider_response_id.clone(),
                    )
                })?;
            let usage = fields(get(&obj, "usage"));
            let prompt = get(&usage, "prompt_tokens").filter(|n| count(Some(n)));
            let completion = get(&usage, "completion_tokens").filter(|n| count(Some(n)));
            reply.usage_reported = Some(prompt.is_some() && completion.is_some());
            if let (Some(p), Some(c)) = (prompt, completion) {
                reply.prompt_tokens = p;
                reply.completion_tokens = c;
            }
            fields(Some(msg))
        }
    };
    reply.tool_calls = calls(provider, get(&message, "tool_calls"))?;
    if priced && reply.usage_reported == Some(false) {
        return Err(Failure::Model(
            "model endpoint reported no token usage, so a priced route cannot be metered",
            reply.provider_response_id,
        ));
    }
    if let Some(s) = get(&message, "content") {
        let text = string(Some(s)).ok_or(Failure::Type("text.replace is not a function"))?;
        reply.content = raw(quote_units(&strip_reasoning(&text)));
    }
    serde_json::to_string(&reply).map_err(|_| Failure::Malformed)
}
