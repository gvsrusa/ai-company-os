import { ActivityFailure, proxyActivities } from '@temporalio/workflow';
import type { BaselineActivities, BaselineOutcome } from './baseline.js';

// Deterministic workflow code only: the download, the sandbox and every write live in activities.
const record = proxyActivities<BaselineActivities>({
  startToCloseTimeout: '1 minute',
  retry: {
    initialInterval: '1 second',
    maximumAttempts: 5,
    nonRetryableErrorTypes: ['EnvelopeRejected', 'CheckNotFound'],
  },
});

/**
 * Baseline check of one repository test profile (ADR-0118): one attempt (a second one would be a
 * different observation of the same commit), then the check ends completed or failed, never
 * silent. The bound covers the download, a pool's pickup and the suite's own timeout.
 */
export async function baselineCheck(
  token: string,
  timeoutSeconds: number,
): Promise<BaselineOutcome> {
  const run = proxyActivities<BaselineActivities>({
    startToCloseTimeout: `${Math.max(60, Math.ceil(timeoutSeconds)) + 420} seconds`,
    retry: { maximumAttempts: 1 },
  });
  try {
    return await run.runBaselineCheck(token);
  } catch (e) {
    const cause = e instanceof ActivityFailure ? (e.cause?.message ?? e.message) : String(e);
    return record.failBaselineCheck(token, cause);
  }
}
