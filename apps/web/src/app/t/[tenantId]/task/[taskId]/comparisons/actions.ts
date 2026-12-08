'use server';
import { AgentRun, ComparisonGroup, type Problem } from '@aicos/contracts';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { micros } from './model';

const enc = encodeURIComponent;
const base = (t: string, task: string) => `/t/${t}/task/${task}/comparisons`;

/** A refusal keeps the typed values; a concurrent decision is said plainly, with what to do. */
function refused(p: Problem, values: Record<string, string>, reload: string): FormState {
  const s = fromProblem(p, values);
  if (p.status === 412)
    return {
      ...s,
      error:
        'This comparison or its brief changed since you opened it. Nothing was saved; reload to see what changed, then decide again.',
      fix: { href: reload, label: 'Reload' },
    };
  if (p.code === 'comparison_already_selected')
    return { ...s, fix: { href: reload, label: 'Reload' } };
  return s;
}

/**
 * Start both attempts under the brief pinned by the preview the person saw. The request id is
 * fixed when the form renders, so a retried submit returns the same group.
 */
export async function startComparisonAction(
  tenantId: string,
  taskId: string,
  clientRequestId: string,
  pin: { briefRevision: number; briefDigest: string },
  attempts: { agentId: string; capMicros: number }[],
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(ComparisonGroup, `/v1/tasks/${enc(taskId)}/comparison-groups`, {
    method: 'POST',
    tenantId,
    canWriteCookies: true,
    body: { clientRequestId, ...pin, attempts },
  });
  revalidatePath(base(tenantId, taskId));
  if (!r.ok) return refused(r.problem, {}, base(tenantId, taskId));
  redirect(`${base(tenantId, taskId)}/${r.data.id}`);
}

/** The preview is a GET of this page with the chosen employees and caps. */
export async function previewComparisonAction(
  tenantId: string,
  taskId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    agentA: text(fd, 'agentA'),
    agentB: text(fd, 'agentB'),
    capA: text(fd, 'capA'),
    capB: text(fd, 'capB'),
  };
  const fieldErrors: Record<string, string> = {};
  for (const k of ['capA', 'capB'] as const)
    if (micros(values[k]) === null) fieldErrors[k] = 'Enter a positive dollar amount, like 0.50.';
  for (const k of ['agentA', 'agentB'] as const)
    if (!values[k]) fieldErrors[k] = 'Choose an employee.';
  if (Object.keys(fieldErrors).length) return { fieldErrors, values };
  redirect(`${base(tenantId, taskId)}?${new URLSearchParams(values)}`);
}

/** Select one attempt's exact output (its terminal event and digest) at the group revision read. */
export async function selectAction(
  tenantId: string,
  taskId: string,
  groupId: string,
  revision: number,
  pick: { attemptId: string; terminalSeq: number; outputDigest: string },
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { rationale: text(fd, 'rationale') };
  const r = await api(ComparisonGroup, `/v1/comparison-groups/${enc(groupId)}/selection`, {
    method: 'POST',
    tenantId,
    canWriteCookies: true,
    ifMatch: revision,
    body: {
      clientRequestId: text(fd, 'idempotencyKey'),
      ...pick,
      ...(values.rationale.trim() ? { rationale: values.rationale } : {}),
    },
  });
  revalidatePath(`${base(tenantId, taskId)}/${groupId}`);
  if (!r.ok) return refused(r.problem, values, `${base(tenantId, taskId)}/${groupId}`);
  return { done: 'Result selected. The other attempt can no longer publish.' };
}

/** Stop the group: live attempts are cancelled and no further effect is admitted. */
export async function stopAction(
  tenantId: string,
  taskId: string,
  groupId: string,
  revision: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { reason: text(fd, 'reason') };
  const r = await api(ComparisonGroup, `/v1/comparison-groups/${enc(groupId)}/stop`, {
    method: 'POST',
    tenantId,
    canWriteCookies: true,
    ifMatch: revision,
    body: values.reason.trim() ? { reason: values.reason } : {},
  });
  revalidatePath(`${base(tenantId, taskId)}/${groupId}`);
  if (!r.ok) return refused(r.problem, values, `${base(tenantId, taskId)}/${groupId}`);
  return { done: 'Comparison stopped. Live attempts were asked to cancel.' };
}

/**
 * Publish the selected result through the task's ordinary start path: a new run of the parent
 * task starts from the selected attempt's exact files and goes through normal review.
 */
export async function publishAction(
  tenantId: string,
  taskId: string,
  groupId: string,
  agentId: string,
  pin: { runId: string; terminalSeq: number; manifestDigest: string },
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(AgentRun, `/v1/tasks/${enc(taskId)}/runs`, {
    method: 'POST',
    tenantId,
    canWriteCookies: true,
    idempotencyKey: text(fd, 'idempotencyKey'),
    body: { agentId, startFrom: pin },
  });
  revalidatePath(`${base(tenantId, taskId)}/${groupId}`);
  if (!r.ok) return refused(r.problem, {}, `${base(tenantId, taskId)}/${groupId}`);
  return { done: 'Publication run started from the selected files.' };
}
