'use server';
import { OneShotRoutine, OneShotRoutinePreview, type OneShotRoutineTerms } from '@aicos/contracts';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { micros, provisionalExpiry } from './model';

const enc = encodeURIComponent;
const listPath = (t: string, c: string) => `/t/${t}/c/${c}/routines`;

export type PreviewState = FormState & {
  preview?: OneShotRoutinePreview;
  /** The exact terms the preview was computed from; approval sends them back unchanged. */
  terms?: OneShotRoutineTerms;
};

/**
 * ADR-0231: preview one scheduled occurrence. The window is chosen in hours after the due instant,
 * which only the server can resolve (time zone rules, DST), so the first call carries a provisional
 * expiry and the second the window the person chose. Nothing is stored.
 */
export async function previewRoutineAction(
  tenantId: string,
  companyId: string,
  _p: PreviewState,
  fd: FormData,
): Promise<PreviewState> {
  const values = {
    title: text(fd, 'title'),
    instruction: text(fd, 'instruction'),
    projectId: text(fd, 'projectId'),
    agentId: text(fd, 'agentId'),
    localTime: text(fd, 'localTime').slice(0, 16),
    timeZone: text(fd, 'timeZone').trim(),
    windowHours: text(fd, 'windowHours'),
    spendLimitMicros: text(fd, 'spendLimitMicros'),
    missedTrigger: text(fd, 'missedTrigger'),
    fold: text(fd, 'fold'),
  };
  const spend = micros(values.spendLimitMicros);
  const hours = Number(values.windowHours);
  const fieldErrors: Record<string, string> = {};
  if (spend === null || spend > 1_000_000)
    fieldErrors.spendLimitMicros = 'Enter an amount from 0 to 1.00 dollars.';
  if (!Number.isInteger(hours) || hours < 1 || hours > 168)
    fieldErrors.windowHours = 'Enter whole hours from 1 to 168.';
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(values.localTime))
    fieldErrors.localTime = 'Choose a date and time.';
  if (Object.keys(fieldErrors).length)
    return { error: 'Fix the highlighted fields and try again.', fieldErrors, values };
  const terms: OneShotRoutineTerms = {
    projectId: values.projectId,
    agentId: values.agentId,
    title: values.title,
    instruction: values.instruction,
    localTime: values.localTime,
    timeZone: values.timeZone,
    expiresAt: provisionalExpiry(values.localTime),
    spendLimitMicros: spend ?? 0,
    missedTrigger: values.missedTrigger === 'catch_up_once' ? 'catch_up_once' : 'skip',
    ...(values.fold === 'earlier' || values.fold === 'later' ? { fold: values.fold } : {}),
  };
  const path = `/v1/companies/${enc(companyId)}/routines/preview`;
  const call = (body: OneShotRoutineTerms) =>
    api(OneShotRoutinePreview, path, { method: 'POST', tenantId, body, canWriteCookies: true });
  const first = await call(terms);
  if (!first.ok) return fromProblem(first.problem, values);
  const s = first.data.schedule;
  const due = s.dueAt ?? s.candidates[0]?.dueAt;
  if (!due) return { preview: first.data, terms, values };
  terms.expiresAt = new Date(Date.parse(due) + hours * 3_600_000).toISOString();
  const second = await call(terms);
  if (!second.ok) return fromProblem(second.problem, values);
  return { preview: second.data, terms, values };
}

/** Approve exactly the previewed terms; any change since the preview is refused as stale. */
export async function approveRoutineAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  let terms: unknown;
  try {
    terms = JSON.parse(text(fd, 'terms'));
  } catch {
    return { error: 'Preview the routine again, then approve it.' };
  }
  const r = await api(OneShotRoutine, `/v1/companies/${enc(companyId)}/routines`, {
    method: 'POST',
    tenantId,
    body: { ...(terms as object), previewBasis: text(fd, 'basis') },
    ...(text(fd, 'idempotencyKey') ? { idempotencyKey: text(fd, 'idempotencyKey') } : {}),
    canWriteCookies: true,
  });
  revalidatePath(listPath(tenantId, companyId));
  if (!r.ok) {
    const s = fromProblem(r.problem, {});
    if (r.problem.code === 'routine_preview_stale')
      s.error =
        'Something the preview showed changed (policy, employee, route or spend authorization). Preview again before approving.';
    return s;
  }
  redirect(`${listPath(tenantId, companyId)}/${r.data.id}`);
}

/** Cancel an enabled routine whose occurrence has not fired yet. */
export async function cancelRoutineAction(
  tenantId: string,
  companyId: string,
  routineId: string,
  version: number,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(OneShotRoutine, `/v1/routines/${enc(routineId)}/cancel`, {
    method: 'POST',
    tenantId,
    body: {},
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`${listPath(tenantId, companyId)}/${routineId}`);
  revalidatePath(listPath(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: 'Cancelled. The occurrence will not fire.' };
}
