import { describe, expect, it } from 'vitest';
import { ApplicationFailure } from '@temporalio/common';
import {
  boundedTimeout,
  deadlinePassed,
  fenced,
  fenceFailure,
  remainingMs,
  RUN_CANCEL_REQUESTED,
  RUN_DEADLINE_PASSED,
} from './run-fence.js';
import { isSpendRefusal } from './spend.js';

describe('run effect fence (ADR-0092)', () => {
  it('maps the database refusals to non-retryable failures', () => {
    const cancel = fenceFailure(
      new Error(
        'run_cancel_requested: cancellation of this run was requested at 2026-11-28; no further effect is authorized',
      ),
    );
    expect(cancel).toBeInstanceOf(ApplicationFailure);
    expect(cancel).toMatchObject({ type: RUN_CANCEL_REQUESTED, nonRetryable: true });
    const late = fenceFailure({
      message: "run_deadline_passed: the run's time limit ended at x; no further effect",
    });
    expect(late).toMatchObject({ type: RUN_DEADLINE_PASSED, nonRetryable: true });
    expect(fenceFailure(new Error('connection reset'))).toBeNull();
    expect(fenceFailure('run_cancel_requested: not an error object')).toBeNull();
    // Already mapped failures pass through unchanged; both count as "not sent".
    const mapped = deadlinePassed(new Date(0));
    expect(fenceFailure(mapped)).toBe(mapped);
    expect(isSpendRefusal(mapped)).toBe(true);
    expect(isSpendRefusal(cancel)).toBe(true);
  });

  it('rethrows a refusal as its failure and anything else unchanged', async () => {
    await expect(
      fenced(() => Promise.reject(new Error('run_deadline_passed: too late'))),
    ).rejects.toMatchObject({ type: RUN_DEADLINE_PASSED });
    const other = new Error('boom');
    await expect(fenced(() => Promise.reject(other))).rejects.toBe(other);
    await expect(fenced(() => Promise.resolve(7))).resolves.toBe(7);
  });

  it('bounds a call by the time left before the deadline', () => {
    const now = 1_000_000;
    expect(remainingMs(null, now)).toBe(Number.POSITIVE_INFINITY);
    expect(boundedTimeout(150_000, null, now)).toBe(150_000);
    expect(boundedTimeout(150_000, new Date(now + 2_500), now)).toBe(2_500);
    expect(boundedTimeout(1_000, new Date(now + 2_500), now)).toBe(1_000);
    // Never zero or negative: the fence refuses an expired call before it is sent.
    expect(boundedTimeout(150_000, new Date(now - 10), now)).toBe(1);
  });
});
