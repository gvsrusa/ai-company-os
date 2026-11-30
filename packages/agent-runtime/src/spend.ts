import {
  MODEL_MAX_OUTPUT,
  MODEL_FRAMING_BASE,
  MODEL_FRAMING_PER_MESSAGE,
  MODEL_FRAMING_PER_TOOL,
  modelInputCeiling,
  modelOutputCeiling,
  modelStepAllowance,
  reserveModelCost,
} from '@aicos/backend-native';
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
export const MAX_OUTPUT_TOKENS_PER_CALL = MODEL_MAX_OUTPUT;
export const FRAMING_TOKENS = {
  base: MODEL_FRAMING_BASE,
  perMessage: MODEL_FRAMING_PER_MESSAGE,
  perTool: MODEL_FRAMING_PER_TOOL,
} as const;

export interface CallBound {
  promptTokens: number;
  outputTokens: number;
  /** The exact body the adapter sends; its digest is recorded with the reservation. */
  body: string;
}

export const isPriced = (p: ModelPricing) => p.promptPer1kMicros > 0 || p.completionPer1kMicros > 0;

export const inputTokenCeiling = modelInputCeiling;

/** Output ceiling for a step: the per-call maximum, never above the run's remaining tokens. */
export const outputCeiling = modelOutputCeiling;

/** Token usage as recorded (absent counts are zero). */
export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
}
/**
 * ADR-0119: the output allowance of a run's next model call, from its pinned token limit and its
 * usage. Each usage given (the run's recorded usage, the usage the workflow carries) counts; the
 * largest wins, so a stale copy can only make the allowance smaller.
 */
export function stepOutputAllowance(
  maxTotalTokens: number,
  ...usage: (TokenUsage | null | undefined)[]
): number {
  return modelStepAllowance(
    maxTotalTokens,
    usage.map((u) => ({
      prompt: Number(u?.promptTokens),
      completion: Number(u?.completionTokens),
    })),
  );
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
  return reserveModelCost(
    BigInt(bound.promptTokens),
    BigInt(bound.outputTokens),
    BigInt(pricing.promptPer1kMicros),
    BigInt(pricing.completionPer1kMicros),
  );
}
