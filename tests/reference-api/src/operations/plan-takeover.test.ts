import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { planTakeoverOf } from './plan-ready.js';
import { takeoverOf } from '../notifications/push.sender.js';

// ADR-0145: the plan takeover episode the worker plans (push-plan `planTakeoverCandidates`).
describe('planTakeoverOf', () => {
  const [s, d, r, a] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  it('parses a never-handed-off plan and a handed-off one', () => {
    expect(planTakeoverOf(`takeover:${s}:plan:${d}:${r}`)).toEqual({
      suspensionId: s,
      plan: `plan:${d}:${r}`,
    });
    expect(planTakeoverOf(`takeover:${s}:plan:${d}:${r}:review:${a}`)).toEqual({
      suspensionId: s,
      plan: `plan:${d}:${r}:review:${a}`,
    });
  });
  it('rejects anything else, and the task takeover parser rejects plans', () => {
    for (const other of [
      `plan:${d}:${r}`,
      `takeover:${s}:task:${d}:v3`,
      `takeover:${s}:plan:${d}`,
      `takeover:${s}:plan:${d}:${r}:review:${a}:x`,
      `takeover:not-a-uuid:plan:${d}:${r}`,
    ])
      expect(planTakeoverOf(other)).toBeNull();
    expect(takeoverOf(`takeover:${s}:plan:${d}:${r}`)).toBeNull();
  });
});
