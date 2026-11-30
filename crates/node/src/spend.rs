use aicos_models::spend::{self, Sign};
use napi::bindgen_prelude::BigInt;
use napi_derive::napi;

#[napi]
pub const MODEL_MAX_OUTPUT: u32 = spend::MAX_OUTPUT;
#[napi]
pub const MODEL_FRAMING_BASE: u32 = spend::FRAMING_BASE;
#[napi]
pub const MODEL_FRAMING_PER_MESSAGE: u32 = spend::FRAMING_PER_MESSAGE;
#[napi]
pub const MODEL_FRAMING_PER_TOOL: u32 = spend::FRAMING_PER_TOOL;

#[napi]
pub fn model_input_ceiling(body: String, messages: f64, tools: f64) -> f64 {
    spend::input_ceiling(body.len(), messages, tools)
}
#[napi]
pub fn model_output_ceiling(total: f64, used: f64) -> f64 {
    spend::output_ceiling(total, used)
}
#[napi(object)]
pub struct TokenUsage {
    pub prompt: f64,
    pub completion: f64,
}
#[napi]
pub fn model_step_allowance(total: f64, usage: Vec<TokenUsage>) -> f64 {
    spend::allowance(total, usage.into_iter().map(|u| (u.prompt, u.completion)))
}
#[napi]
pub fn model_call_cost(
    prompt: f64,
    completion: f64,
    prompt_rate: f64,
    completion_rate: f64,
) -> f64 {
    spend::call_cost(prompt, completion, prompt_rate, completion_rate)
}

fn integer(n: BigInt) -> spend::BigInt {
    let sign = if n.sign_bit { Sign::Minus } else { Sign::Plus };
    let bytes: Vec<_> = n.words.into_iter().flat_map(u64::to_le_bytes).collect();
    spend::BigInt::from_bytes_le(sign, &bytes)
}
#[napi]
pub fn reserve_model_cost(
    prompt: BigInt,
    output: BigInt,
    prompt_rate: BigInt,
    output_rate: BigInt,
) -> BigInt {
    let result = spend::reservation(
        integer(prompt),
        integer(output),
        integer(prompt_rate),
        integer(output_rate),
    );
    let (sign, words) = result.to_u64_digits();
    BigInt {
        sign_bit: sign == Sign::Minus,
        words,
    }
}
