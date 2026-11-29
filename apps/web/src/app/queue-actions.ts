'use server';

import { revalidatePath } from 'next/cache';
import { PlanDraftQueueDismissal } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, type FormState } from '@/server/forms';

/**
 * ADR-0095: removes a ready plan from the signed-in person's own "Needs attention" list for the
 * draft version they saw. The plan stays ready on its objective; nothing is applied or started.
 */
export async function dismissPlanAction(
  tenantId: string,
  draftId: string,
  version: number,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(
    PlanDraftQueueDismissal,
    `/v1/plan-drafts/${encodeURIComponent(draftId)}/queue-dismissal`,
    { method: 'POST', body: {}, tenantId, ifMatch: version, canWriteCookies: true },
  );
  revalidatePath(`/t/${tenantId}`);
  if (!r.ok)
    return r.status === 412
      ? {
          error:
            'This plan changed since the list was loaded. The list now shows its current version; open it to review the changes, or dismiss it again.',
        }
      : fromProblem(r.problem, {});
  return { done: 'Dismissed from your list. The plan is still ready on its objective.' };
}
