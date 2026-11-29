import type { ModelAdapter, ModelPricing, ModelRequest } from './model.js';

/**
 * Upper bounds of one provider call, reserved before the call is sent (ADR-0069).
 *
 * Input: no tokenizer is shipped, so the bound is a documented hard ceiling on the exact
 * serialized request body: its UTF-8 byte length (a byte-level BPE or byte-fallback tokenizer
 * never emits more tokens than input bytes) plus a framing allowance for the chat template the
 * provider wraps around it (per message, per tool schema and a fixed base). Output: the
 * `maxOutputTokens` the adapter sends and the provider enforces. A call whose reported usage
 * exceeds either bound is recorded in full and disables that tariff for capped work.
 */
export const MAX_OUTPUT_TOKENS_PER_CALL = 4096;
export const FRAMING_TOKENS = { base: 256, perMessage: 32, perTool: 32 } as const;

export interface CallBound {
  promptTokens: number;
  outputTokens: number;
  /** The exact body the adapter sends; its digest is recorded with the reservation. */
  body: string;
}

export const isPriced = (p: ModelPricing) => p.promptPer1kMicros > 0 || p.completionPer1kMicros > 0;

const utf8 = new TextEncoder();

export function inputTokenCeiling(body: string, messages: number, tools: number): number {
  return (
    utf8.encode(body).length +
    FRAMING_TOKENS.base +
    FRAMING_TOKENS.perMessage * messages +
    FRAMING_TOKENS.perTool * tools
  );
}

/** Output ceiling for a step: the per-call maximum, never above the run's remaining tokens. */
export function outputCeiling(maxTotalTokens: number, usedTokens: number): number {
  return Math.max(1, Math.min(MAX_OUTPUT_TOKENS_PER_CALL, maxTotalTokens - usedTokens));
}

/** Token usage as recorded (absent counts are zero). */
export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
}
const tokensOf = (u: TokenUsage | null | undefined) =>
  Math.max(0, Number(u?.promptTokens) || 0) + Math.max(0, Number(u?.completionTokens) || 0);

/**
 * ADR-0119: the output allowance of a run's next model call, from its pinned token limit and its
 * usage. Each usage given (the run's recorded usage, the usage the workflow carries) counts; the
 * largest wins, so a stale copy can only make the allowance smaller.
 */
export function stepOutputAllowance(
  maxTotalTokens: number,
  ...usage: (TokenUsage | null | undefined)[]
): number {
  return outputCeiling(maxTotalTokens, Math.max(0, ...usage.map(tokensOf)));
}

/**
 * The call's bounds, or null when the adapter cannot bound its usage (no serialized request or
 * no provider-enforced output ceiling). A paid unbounded route is refused on capped projects.
 */
export function callBound(adapter: ModelAdapter, req: ModelRequest): CallBound | null {
  if (!adapter.boundsOutput || !adapter.serializeRequest || req.maxOutputTokens === undefined)
    return null;
  const body = adapter.serializeRequest(req);
  return {
    promptTokens: inputTokenCeiling(body, req.messages.length, req.tools.length),
    outputTokens: req.maxOutputTokens,
    body,
  };
}

/** ceil((P × promptRate + O × outputRate) / 1000) in exact integer arithmetic. */
export function reservationMicros(
  bound: { promptTokens: number; outputTokens: number },
  pricing: ModelPricing,
): bigint {
  const n =
    BigInt(bound.promptTokens) * BigInt(pricing.promptPer1kMicros) +
    BigInt(bound.outputTokens) * BigInt(pricing.completionPer1kMicros);
  return (n + 999n) / 1000n;
}
