import { describe, expect, it } from 'vitest';
import { exhaustedBudget, tokensOverLimit, type RunLimits, type RunUsage } from './policy.js';

/** ADR-0102: the post-response token check, and how it meets the pre-step check at the limit. */
const limits: RunLimits = {
  maxSteps: 10,
  maxToolCalls: 10,
  maxTotalTokens: 1000,
  maxDurationSeconds: 60,
};
const usage = (promptTokens: number, completionTokens: number): RunUsage => ({
  steps: 1,
  toolCalls: 0,
  promptTokens,
  completionTokens,
  costMicros: 0,
});

describe('tokensOverLimit', () => {
  it('stops only strictly over the limit, with the limit and the actual count', () => {
    expect(tokensOverLimit(usage(899, 100), limits)).toBeNull();
    expect(tokensOverLimit(usage(900, 100), limits)).toBeNull();
    expect(tokensOverLimit(usage(900, 101), limits)).toEqual({
      limit: 1000,
      used: 1001,
      reason:
        "token_limit_exceeded: the model's answer brought the run to 1001 tokens, over its limit of 1000; none of its tool calls ran and nothing was published",
    });
  });

  it('at exactly the limit the answer counts, and the next model step is refused', () => {
    expect(tokensOverLimit(usage(900, 100), limits)).toBeNull();
    expect(exhaustedBudget(usage(900, 100), limits, 0)).toBe('token limit of 1000 reached');
    expect(exhaustedBudget(usage(899, 100), limits, 0)).toBeNull();
  });
});
