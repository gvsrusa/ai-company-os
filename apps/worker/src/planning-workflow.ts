import { ActivityFailure, proxyActivities } from '@temporalio/workflow';
import type { PlanningActivities, PlanningOutcome } from './planning.js';

// Deterministic workflow code only: the model call and every write live in activities.
// One attempt: a retried planning call would be charged twice (ADR-0059).
const record = proxyActivities<PlanningActivities>({
  startToCloseTimeout: '1 minute',
  retry: {
    initialInterval: '1 second',
    maximumAttempts: 5,
    nonRetryableErrorTypes: ['EnvelopeRejected', 'RunNotFound'],
  },
});

/** Planning run of one plan draft (ADR-0059): the draft ends ready or failed, never silent. */
export async function planDraft(
  token: string,
  maxDurationSeconds: number,
): Promise<PlanningOutcome> {
  const planning = proxyActivities<PlanningActivities>({
    startToCloseTimeout: `${Math.max(60, Math.ceil(maxDurationSeconds) + 60)} seconds`,
    retry: { maximumAttempts: 1 },
  });
  try {
    return await planning.generatePlanDraft(token);
  } catch (e) {
    const cause = e instanceof ActivityFailure ? (e.cause?.message ?? e.message) : String(e);
    return record.failPlanDraft(token, cause);
  }
}
