import { describe, expect, it } from 'vitest';
import {
  NO_REFUSAL_STREAK,
  nextRefusalStreak,
  refusalCorrection,
  refusalStopReason,
  REFUSAL_CORRECTION_AT,
  REFUSAL_STOP_AT,
  type ToolRefusal,
} from './refusal-streak.js';

const r = (key: string): ToolRefusal => ({
  key,
  tool: 'workspace_write',
  code: 'path_refused',
  message: 'path .git/x is not allowed',
});

describe('nextRefusalStreak (ADR-0137)', () => {
  it('counts the same refusal-only batch in a row: one correction, then the cutoff', () => {
    let s = NO_REFUSAL_STREAK;
    s = nextRefusalStreak(s, [{ refusal: r('k'), seq: 10 }]);
    expect(s.count).toBe(1);
    s = nextRefusalStreak(s, [{ refusal: r('k'), seq: 20 }]);
    expect(s.count).toBe(REFUSAL_CORRECTION_AT);
    expect(refusalCorrection(s)).toMatch(/same workspace_write call.*run ends/);
    s = nextRefusalStreak(s, [{ refusal: r('k'), seq: 30 }]);
    expect(s.count).toBe(REFUSAL_STOP_AT);
    expect(s.seqs).toEqual([10, 20, 30]);
    expect(refusalStopReason(s)).toMatch(
      /^repeated_tool_refusal: .*workspace_write.*path_refused.*#10, #20, #30/,
    );
  });

  it('resets on a successful sibling, a changed key, or an empty batch', () => {
    const one = nextRefusalStreak(NO_REFUSAL_STREAK, [{ refusal: r('k'), seq: 1 }]);
    const two = nextRefusalStreak(one, [{ refusal: r('k'), seq: 2 }]);
    expect(nextRefusalStreak(two, [{ refusal: r('k'), seq: 3 }, null])).toEqual(NO_REFUSAL_STREAK);
    expect(nextRefusalStreak(two, [{ refusal: r('other'), seq: 3 }]).count).toBe(1);
    expect(nextRefusalStreak(two, [])).toEqual(NO_REFUSAL_STREAK);
  });

  it('treats a batch by its distinct keys: duplicates of the same refusal are the same batch', () => {
    const one = nextRefusalStreak(NO_REFUSAL_STREAK, [{ refusal: r('k'), seq: 1 }]);
    const two = nextRefusalStreak(one, [
      { refusal: r('k'), seq: 4 },
      { refusal: r('k'), seq: 7 },
    ]);
    expect(two.count).toBe(2);
    expect(two.seqs).toEqual([1, 4, 7]);
    const mixed = nextRefusalStreak(two, [
      { refusal: r('k'), seq: 10 },
      { refusal: r('j'), seq: 13 },
    ]);
    expect(mixed.count).toBe(1);
  });
});
