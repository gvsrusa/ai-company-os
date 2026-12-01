import { proxyActivities } from '@temporalio/workflow';

/** Exercise signed activities with a genuine Temporal activity context, including retries of terminal work. */
export async function signedActivity(
  queue: string,
  name: 'generatePlanDraft' | 'failPlanDraft' | 'runBaselineCheck' | 'failBaselineCheck',
  args: string[],
): Promise<string> {
  const activities = proxyActivities<Record<string, (...args: string[]) => Promise<string>>>({
    taskQueue: queue,
    startToCloseTimeout: '10 minutes',
    retry: { maximumAttempts: 1 },
  });
  return activities[name]!(...args);
}
