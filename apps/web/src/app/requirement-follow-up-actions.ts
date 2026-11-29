'use server';

import { revalidatePath } from 'next/cache';
import { TaskFollowUp } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

const STALE =
  'This requirement changed since you opened it. The page shows the current version; review it and try again.';
const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

/**
 * ADR-0126: a fresh backlog task on this agreed successor for a task of the replaced requirement
 * that can no longer be carried forward, with the title, description and criteria the person
 * confirmed. One version-checked, idempotent request; the original task keeps its history.
 */
export async function createFollowUpAction(
  tenantId: string,
  requirementId: string,
  version: number,
  predecessorTaskId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    title: text(fd, 'title'),
    description: text(fd, 'description'),
    acceptanceCriteria: text(fd, 'acceptanceCriteria'),
  };
  if (!values.title.trim())
    return {
      error: 'Give the new task a title.',
      fieldErrors: { title: 'Enter a title.' },
      values,
    };
  const r = await api(
    TaskFollowUp,
    `/v1/requirements/${encodeURIComponent(requirementId)}/follow-ups`,
    {
      method: 'POST',
      body: {
        predecessorTaskId,
        title: values.title,
        description: values.description,
        acceptanceCriteria: lines(values.acceptanceCriteria),
      },
      tenantId,
      ifMatch: version,
      ...(text(fd, 'idempotencyKey') ? { idempotencyKey: text(fd, 'idempotencyKey') } : {}),
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/r/${requirementId}`);
  if (!r.ok) return r.status === 412 ? { error: STALE, values } : fromProblem(r.problem, values);
  return { done: `Created “${r.data.taskTitle}” in the backlog, linked to this requirement.` };
}
