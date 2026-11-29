'use server';

import { z } from 'zod';
import { RunBrief } from '@aicos/contracts';
import { api } from '@/server/api';

/**
 * ADR-0113: the brief of the run a reviewer selects in a decision form. `brief` carries the API's
 * comparison (it may say the brief was never captured); `unavailable` means the comparison
 * could not be read, including a run that is not a run of this task (a forged or stale id): the
 * form then says it cannot tell, never that nothing changed. The decision itself is validated
 * again by the API on submission (same task, task version).
 */
export type ReviewRunBriefResult =
  { kind: 'brief'; brief: z.infer<typeof RunBrief> } | { kind: 'unavailable' };

const Id = z.uuid();

export async function loadReviewRunBriefAction(
  tenantId: string,
  taskId: string,
  runId: string,
): Promise<ReviewRunBriefResult> {
  const ids = [tenantId, taskId, runId].map((v) => Id.safeParse(v));
  if (ids.some((r) => !r.success)) return { kind: 'unavailable' };
  try {
    const res = await api(RunBrief, `/v1/agent-runs/${encodeURIComponent(runId)}/brief`, {
      tenantId,
    });
    if (!res.ok || res.data.taskId !== taskId || res.data.runId !== runId)
      return { kind: 'unavailable' };
    return { kind: 'brief', brief: res.data };
  } catch (e) {
    // A redirect to sign in (expired session) must still happen.
    if (e && typeof e === 'object' && 'digest' in e) throw e;
    return { kind: 'unavailable' };
  }
}
