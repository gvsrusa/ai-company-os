'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { PlanDraft } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

/** Task plan drafts on the objective page (ADR-0059). */
const values = (fd: FormData) => {
  const v: Record<string, string> = {};
  for (const [k, val] of fd.entries())
    if (typeof val === 'string' && !k.startsWith('$') && k !== 'idempotencyKey') v[k] = val;
  return v;
};
const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
const STALE =
  'This plan draft changed since you opened it. The page now shows the current version; review it and try again.';
const page = (tenantId: string, objectiveId: string) => `/t/${tenantId}/o/${objectiveId}`;

export async function draftPlanAction(
  tenantId: string,
  objectiveId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(PlanDraft, `/v1/objectives/${encodeURIComponent(objectiveId)}/plan-drafts`, {
    method: 'POST',
    body: { projectId: text(fd, 'projectId'), agentId: text(fd, 'agentId') },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, objectiveId));
  if (!r.ok) return { ...fromProblem(r.problem, values(fd)), nextKey: randomUUID() };
  return {
    nextKey: randomUUID(),
    done:
      r.data.status === 'failed'
        ? `The planning run could not start: ${r.data.failureReason ?? 'no reason recorded'}`
        : `${r.data.plannerName} is drafting a plan for ${r.data.projectName}.`,
  };
}

async function patchTask(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  version: number,
  edit: Record<string, unknown>,
  fd: FormData,
  done: string,
): Promise<FormState> {
  const r = await api(PlanDraft, `/v1/plan-drafts/${encodeURIComponent(draftId)}`, {
    method: 'PATCH',
    body: { tasks: [edit] },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, objectiveId));
  if (!r.ok)
    return r.status === 412
      ? { error: STALE, values: values(fd) }
      : fromProblem(r.problem, values(fd));
  return { done };
}

export async function editPlanTaskAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  version: number,
  key: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  return patchTask(
    tenantId,
    objectiveId,
    draftId,
    version,
    {
      key,
      title: text(fd, 'title'),
      description: text(fd, 'description'),
      acceptanceCriteria: lines(text(fd, 'acceptanceCriteria')),
      dependsOn: fd.getAll('dependsOn').filter((x): x is string => typeof x === 'string'),
      selected: text(fd, 'selected') === 'true',
    },
    fd,
    'Saved the planned task.',
  );
}

export async function selectPlanTaskAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  version: number,
  key: string,
  selected: boolean,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  return patchTask(
    tenantId,
    objectiveId,
    draftId,
    version,
    { key, selected },
    fd,
    selected ? 'Included in the plan.' : 'Left out of the plan.',
  );
}

export async function applyPlanAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(PlanDraft, `/v1/plan-drafts/${encodeURIComponent(draftId)}/apply`, {
    method: 'POST',
    tenantId,
    ifMatch: version,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, objectiveId));
  if (!r.ok)
    return r.status === 412
      ? { error: STALE, nextKey: randomUUID() }
      : { ...fromProblem(r.problem, {}), nextKey: randomUUID() };
  revalidatePath(`/t/${tenantId}/p/${r.data.projectId}`);
  const n = r.data.tasks.filter((t) => t.createdTaskId).length;
  return { done: `Created ${n} proposed ${n === 1 ? 'task' : 'tasks'} in ${r.data.projectName}.` };
}
