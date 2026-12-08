//! Model provider wire formats. The reservation digest and the HTTP body use these exact bytes.
pub mod capability;
pub mod http;
pub mod key_group;
pub mod receipt;
pub mod response;
pub mod routing;
pub mod spend;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Provider {
    Ollama,
    Compatible,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request<'a> {
    #[serde(borrow)]
    model: &'a RawValue,
    #[serde(borrow)]
    messages: Vec<Message<'a>>,
    #[serde(borrow)]
    tools: Vec<&'a RawValue>,
    #[serde(borrow)]
    max_output_tokens: Option<&'a RawValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Message<'a> {
    role: String,
    #[serde(borrow)]
    content: &'a RawValue,
    #[serde(borrow)]
    tool_calls: Option<Vec<Call<'a>>>,
    #[serde(borrow)]
    tool_call_id: Option<&'a RawValue>,
    #[serde(borrow)]
    name: Option<&'a RawValue>,
}
#[derive(Deserialize)]
struct Call<'a> {
    #[serde(borrow)]
    id: &'a RawValue,
    #[serde(borrow)]
    name: &'a RawValue,
    #[serde(borrow)]
    arguments: &'a RawValue,
}

#[derive(Serialize)]
struct Body<'a> {
    model: &'a RawValue,
    stream: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    think: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    options: Option<Options<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    temperature: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    seed: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    store: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_tokens: Option<&'a RawValue>,
    messages: Vec<WireMessage<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tools: Option<Vec<Tool<'a>>>,
}
#[derive(Serialize)]
struct Options<'a> {
    temperature: u32,
    seed: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    num_predict: Option<&'a RawValue>,
}
#[derive(Serialize)]
struct WireMessage<'a> {
    role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_call_id: Option<&'a RawValue>,
    content: &'a RawValue,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_name: Option<&'a RawValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_calls: Option<Vec<WireCall<'a>>>,
}
#[derive(Serialize)]
struct Tool<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    function: &'a RawValue,
}
#[derive(Serialize)]
struct WireCall<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<&'a RawValue>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "type")]
    kind: Option<&'static str>,
    function: Function<'a>,
}
#[derive(Serialize)]
struct Function<'a> {
    name: &'a RawValue,
    arguments: Arguments<'a>,
}
#[derive(Serialize)]
#[serde(untagged)]
enum Arguments<'a> {
    Raw(&'a RawValue),
    Encoded(&'a str),
}

pub fn serialize_request(
    provider: Provider,
    input: &str,
    store: bool,
) -> Result<String, serde_json::Error> {
    let request: Request = serde_json::from_str(input)?;
    let compatible = provider == Provider::Compatible;
    let messages = request
        .messages
        .into_iter()
        .map(|m| {
            let tool = m.role == "tool";
            let tool_calls = if m.role == "assistant" {
                m.tool_calls.filter(|cs| !cs.is_empty()).map(|cs| {
                    cs.into_iter()
                        .map(|c| WireCall {
                            id: compatible.then_some(c.id),
                            kind: compatible.then_some("function"),
                            function: Function {
                                name: c.name,
                                arguments: if compatible {
                                    Arguments::Encoded(c.arguments.get())
                                } else {
                                    Arguments::Raw(c.arguments)
                                },
                            },
                        })
                        .collect()
                })
            } else {
                None
            };
            WireMessage {
                role: m.role,
                tool_call_id: if tool && compatible {
                    m.tool_call_id
                } else {
                    None
                },
                content: m.content,
                tool_name: if tool && !compatible { m.name } else { None },
                tool_calls,
            }
        })
        .collect();
    let tools = (!compatible || !request.tools.is_empty()).then(|| {
        request
            .tools
            .into_iter()
            .map(|f| Tool {
                kind: "function",
                function: f,
            })
            .collect()
    });
    serde_json::to_string(&Body {
        model: request.model,
        stream: false,
        think: (!compatible).then_some(false),
        options: (!compatible).then_some(Options {
            temperature: 0,
            seed: 7,
            num_predict: request.max_output_tokens,
        }),
        temperature: compatible.then_some(0),
        seed: compatible.then_some(7),
        store: (compatible && store).then_some(true),
        max_tokens: if compatible {
            request.max_output_tokens
        } else {
            None
        },
        messages,
        tools,
    })
}
