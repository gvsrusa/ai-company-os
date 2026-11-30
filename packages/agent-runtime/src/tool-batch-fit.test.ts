import { describe, expect, it } from 'vitest';
import { oversizedToolBatch, toolCallBudgetExhausted, type RunLimits } from './policy.js';

/** ADR-0189: the whole tool batch is checked against the remaining allowance before it runs. */
const limits: RunLimits = {
  maxSteps: 10,
  maxToolCalls: 6,
  maxTotalTokens: 1000,
  maxDurationSeconds: 60,
};
const used = (toolCalls: number) => ({ toolCalls });

describe('oversizedToolBatch', () => {
  it('refuses a batch over the remaining allowance, with the counts', () => {
    expect(oversizedToolBatch(2, used(5), limits)).toEqual({
      requested: 2,
      remaining: 1,
      limit: 6,
      reason:
        "tool_batch_over_allowance: Requested 2 tool calls with 1 remaining. None of them ran; the run's tool-call limit is 6",
    });
    expect(oversizedToolBatch(7, used(0), limits)?.remaining).toBe(6);
  });

  it('lets an exact fit and a smaller batch run', () => {
    expect(oversizedToolBatch(1, used(5), limits)).toBeNull();
    expect(oversizedToolBatch(6, used(0), limits)).toBeNull();
    expect(oversizedToolBatch(2, used(3), limits)).toBeNull();
    expect(oversizedToolBatch(0, used(6), limits)).toBeNull();
  });

  it('leaves a run with nothing left to the per-call check (its reason unchanged)', () => {
    expect(oversizedToolBatch(2, used(6), limits)).toBeNull();
    expect(oversizedToolBatch(1, used(7), limits)).toBeNull();
    expect(
      toolCallBudgetExhausted(
        { ...used(6), steps: 1, promptTokens: 0, completionTokens: 0, costMicros: 0 },
        limits,
      ),
    ).toBe('tool-call limit of 6 reached');
  });
});
