'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { PlanDraft, PlanDraftQueueDismissal } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

/**
 * ADR-0095: removes a ready plan from the signed-in person's own "Needs attention" list for the
 * draft version they saw. ADR-0145: also for the review handoff they saw (`revision`, 0 when it
 * was never handed off), so a form loaded before the plan changed hands dismisses nothing. The
 * plan stays ready on its objective; nothing is applied or started.
 */
export async function dismissPlanAction(
  tenantId: string,
  draftId: string,
  version: number,
  revision: number,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(
    PlanDraftQueueDismissal,
    `/v1/plan-drafts/${encodeURIComponent(draftId)}/queue-dismissal`,
    {
      method: 'POST',
      body: { assignmentRevision: revision },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}`);
  if (!r.ok)
    return r.status === 412
      ? {
          error:
            'This plan changed or was handed off since the list was loaded, so nothing was dismissed. Reload the list to see its current version and who it waits for, then dismiss it again if it is still yours.',
        }
      : r.status === 403
        ? {
            error:
              'This plan no longer waits for you: it was handed off since the list was loaded, so nothing was dismissed. Reload the list.',
          }
        : fromProblem(r.problem, {});
  return { done: 'Dismissed from your list. The plan is still ready on its objective.' };
}

/**
 * ADR-0103: removes a failed plan from the signed-in person's own list for the draft version they
 * saw. The failed draft stays on its objective, where it can still be generated again.
 */
export async function dismissFailedPlanAction(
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
      ? { error: 'This plan changed since the list was loaded. Reload the list and try again.' }
      : fromProblem(r.problem, {});
  return { done: 'Dismissed from your list. The failed plan stays on its objective.' };
}

/**
 * ADR-0103: "Generate again" for a failed plan: a new draft and planning run, under the current
 * eligibility and budget checks. A plan already generated again answers with that replacement,
 * so a second click never starts a second run.
 */
export async function retryPlanAction(
  tenantId: string,
  draftId: string,
  version: number,
  objectiveId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(PlanDraft, `/v1/plan-drafts/${encodeURIComponent(draftId)}/retry`, {
    method: 'POST',
    body: {},
    tenantId,
    ifMatch: version,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}`);
  revalidatePath(`/t/${tenantId}/o/${objectiveId}`);
  if (!r.ok)
    return r.status === 412
      ? {
          error: 'This plan changed since the page was loaded. Reload and try again.',
          nextKey: randomUUID(),
        }
      : { ...fromProblem(r.problem, {}), nextKey: randomUUID() };
  return {
    nextKey: randomUUID(),
    done:
      r.data.status === 'failed'
        ? `The new planning run could not start: ${r.data.failureReason ?? 'no reason recorded'}`
        : `${r.data.plannerName} is generating the plan for ${r.data.projectName} again.`,
  };
}
