'use server';

import { revalidatePath } from 'next/cache';
import { RequirementCarryForward } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

const STALE =
  'This requirement changed since you opened it. The page shows the current version; review it and try again.';

/**
 * ADR-0121: link the chosen unstarted tasks of the replaced requirement to this agreed successor
 * as well. One version-checked, idempotent request; the predecessor's links stay.
 */
export async function carryForwardAction(
  tenantId: string,
  requirementId: string,
  version: number,
  successorKey: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const taskIds = fd.getAll('taskIds').filter((x): x is string => typeof x === 'string');
  if (taskIds.length === 0)
    return {
      error: `Choose at least one task to carry forward to ${successorKey}.`,
      fieldErrors: { taskIds: 'Choose at least one task.' },
    };
  const r = await api(
    RequirementCarryForward,
    `/v1/requirements/${encodeURIComponent(requirementId)}/carry-forward`,
    {
      method: 'POST',
      body: { taskIds },
      tenantId,
      ifMatch: version,
      ...(text(fd, 'idempotencyKey') ? { idempotencyKey: text(fd, 'idempotencyKey') } : {}),
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/r/${requirementId}`);
  if (!r.ok) return r.status === 412 ? { error: STALE } : fromProblem(r.problem, {});
  if (r.data.predecessor) revalidatePath(`/t/${tenantId}/r/${r.data.predecessor.id}`);
  return {
    done: `${taskIds.length === 1 ? 'The task is' : `${taskIds.length} tasks are`} now linked to ${successorKey} as well.`,
  };
}
