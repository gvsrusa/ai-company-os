//! Per-call token limits and spend calculations used by hosted and private workers.
pub use num_bigint::{BigInt, Sign};

pub const MAX_OUTPUT: u32 = 4096;
pub const FRAMING_BASE: u32 = 256;
pub const FRAMING_PER_MESSAGE: u32 = 32;
pub const FRAMING_PER_TOOL: u32 = 32;

pub fn input_ceiling(bytes: usize, messages: f64, tools: f64) -> f64 {
    bytes as f64
        + f64::from(FRAMING_BASE)
        + f64::from(FRAMING_PER_MESSAGE) * messages
        + f64::from(FRAMING_PER_TOOL) * tools
}

pub fn output_ceiling(total: f64, used: f64) -> f64 {
    (total - used).clamp(1.0, f64::from(MAX_OUTPUT))
}

pub fn allowance(total: f64, usage: impl IntoIterator<Item = (f64, f64)>) -> f64 {
    let used = usage
        .into_iter()
        .map(|(prompt, completion)| prompt.max(0.0) + completion.max(0.0))
        .fold(0.0, f64::max);
    output_ceiling(total, used)
}

pub fn call_cost(prompt: f64, completion: f64, prompt_rate: f64, completion_rate: f64) -> f64 {
    ((prompt * prompt_rate + completion * completion_rate) / 1000.0).ceil()
}

/// Reservations use integer arithmetic even when either rate-times-token product exceeds 2^53.
pub fn reservation(
    prompt: BigInt,
    output: BigInt,
    prompt_rate: BigInt,
    output_rate: BigInt,
) -> BigInt {
    (prompt * prompt_rate + output * output_rate + 999u16) / 1000u16
}
