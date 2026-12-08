'use server';
import {
  RecurringRoutine,
  RecurringRoutinePreview,
  type RecurringRoutineTerms,
} from '@aicos/contracts';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { micros } from './model';

const enc = encodeURIComponent;
const listPath = (t: string, c: string) => `/t/${t}/c/${c}/routines`;
const recordPath = (t: string, c: string, r: string) => `${listPath(t, c)}/recurring/${r}`;

export type RecurringPreviewState = FormState & {
  preview?: RecurringRoutinePreview;
  /** The exact terms the preview was computed from; approval sends them back unchanged. */
  terms?: RecurringRoutineTerms;
};

const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

/**
 * Cowork 19b (ADR-0231 addendum): preview a recurring schedule — upcoming local and UTC times,
 * daylight-saving gaps and repeats, context, caps, route and blockers. Nothing is stored.
 */
export async function previewRecurringAction(
  tenantId: string,
  companyId: string,
  _p: RecurringPreviewState,
  fd: FormData,
): Promise<RecurringPreviewState> {
  const values = {
    title: text(fd, 'title'),
    instruction: text(fd, 'instruction'),
    projectId: text(fd, 'projectId'),
    agentId: text(fd, 'agentId'),
    scheduleKind: text(fd, 'scheduleKind'),
    expression: text(fd, 'expression').trim().replace(/\s+/g, ' '),
    everyMinutes: text(fd, 'everyMinutes'),
    anchorLocalTime: text(fd, 'anchorLocalTime').slice(0, 16),
    timeZone: text(fd, 'timeZone').trim(),
    fold: text(fd, 'fold'),
    endsLocal: text(fd, 'endsLocal').slice(0, 16),
    missedTrigger: text(fd, 'missedTrigger'),
    contextKind: text(fd, 'contextKind'),
    sessionId: text(fd, 'sessionId').trim(),
    boundary: text(fd, 'boundary'),
    pinnedRevision: text(fd, 'pinnedRevision'),
    occurrenceCap: text(fd, 'occurrenceCap'),
    cumulativeCap: text(fd, 'cumulativeCap'),
  };
  const fieldErrors: Record<string, string> = {};
  const interval = values.scheduleKind === 'interval';
  const minutes = Number(values.everyMinutes);
  if (interval && (!Number.isInteger(minutes) || minutes < 15 || minutes > 92 * 1440))
    fieldErrors.everyMinutes = 'Enter whole minutes, at least 15.';
  if (interval && !LOCAL.test(values.anchorLocalTime))
    fieldErrors.anchorLocalTime = 'Choose the first date and time.';
  if (!interval && values.expression.split(' ').length !== 5)
    fieldErrors.expression = 'Enter five fields: minute hour day-of-month month day-of-week.';
  if (!LOCAL.test(values.endsLocal)) fieldErrors.endsLocal = 'Choose when the authority ends.';
  const occurrence = micros(values.occurrenceCap);
  const cumulative = micros(values.cumulativeCap);
  if (occurrence === null || occurrence > 1_000_000)
    fieldErrors.occurrenceCap = 'Enter an amount from 0 to 1.00 dollars.';
  if (cumulative === null || cumulative > 100_000_000)
    fieldErrors.cumulativeCap = 'Enter an amount from 0 to 100.00 dollars.';
  else if (occurrence !== null && cumulative < occurrence)
    fieldErrors.cumulativeCap = 'The total cap must be at least the per-occurrence cap.';
  const continuing = values.contextKind === 'continuing';
  const pinned = continuing && values.boundary === 'pinned';
  const revision = Number(values.pinnedRevision);
  if (continuing && !/^[0-9a-f-]{36}$/i.test(values.sessionId))
    fieldErrors.sessionId = 'Paste the conversation id.';
  if (pinned && (!Number.isInteger(revision) || revision < 0))
    fieldErrors.pinnedRevision = 'Enter the conversation revision to pin.';
  if (Object.keys(fieldErrors).length)
    return { error: 'Fix the highlighted fields and try again.', fieldErrors, values };
  const terms: RecurringRoutineTerms = {
    projectId: values.projectId,
    agentId: values.agentId,
    title: values.title,
    instruction: values.instruction,
    schedule: interval
      ? { kind: 'interval', everySeconds: minutes * 60, anchorLocalTime: values.anchorLocalTime }
      : { kind: 'cron', expression: values.expression },
    timeZone: values.timeZone,
    fold: values.fold === 'later' ? 'later' : 'earlier',
    // ponytail: the end is entered as a UTC wall time; the preview shows it back in UTC.
    endsAt: new Date(`${values.endsLocal}:00Z`).toISOString(),
    missedTrigger: values.missedTrigger === 'catch_up_once' ? 'catch_up_once' : 'skip',
    context: !continuing
      ? { kind: 'fresh' }
      : pinned
        ? {
            kind: 'continuing',
            sessionId: values.sessionId,
            boundary: 'pinned',
            pinnedRevision: revision,
          }
        : { kind: 'continuing', sessionId: values.sessionId, boundary: 'latest' },
    occurrenceCapMicros: occurrence ?? 0,
    cumulativeCapMicros: cumulative ?? 0,
  };
  const r = await api(
    RecurringRoutinePreview,
    `/v1/companies/${enc(companyId)}/recurring-routines/preview`,
    { method: 'POST', tenantId, body: terms, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, values);
  return { preview: r.data, terms, values };
}

const staleText =
  'Something the preview showed changed (policy, employee, route, spend authorization, conversation or upcoming times). Preview again before approving.';

/** Approve exactly the previewed schedule; any change since the preview is refused as stale. */
export async function approveRecurringAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  let terms: unknown;
  try {
    terms = JSON.parse(text(fd, 'terms'));
  } catch {
    return { error: 'Preview the schedule again, then approve it.' };
  }
  const r = await api(RecurringRoutine, `/v1/companies/${enc(companyId)}/recurring-routines`, {
    method: 'POST',
    tenantId,
    body: { ...(terms as object), previewBasis: text(fd, 'basis') },
    ...(text(fd, 'idempotencyKey') ? { idempotencyKey: text(fd, 'idempotencyKey') } : {}),
    canWriteCookies: true,
  });
  revalidatePath(listPath(tenantId, companyId));
  if (!r.ok) {
    const s = fromProblem(r.problem, {});
    if (r.problem.code === 'routine_preview_stale') s.error = staleText;
    return s;
  }
  redirect(recordPath(tenantId, companyId, r.data.id));
}

/**
 * Pause, resume (with the reviewed basis and, when offered, the one approved catch-up), cancel,
 * or approve an AI employee's draft as previewed. Each sends the version the person saw.
 */
export async function recurringAction(
  tenantId: string,
  companyId: string,
  routineId: string,
  version: number,
  act: 'pause' | 'resume' | 'cancel' | 'approval',
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body =
    act === 'resume'
      ? { previewBasis: text(fd, 'basis'), ...(fd.get('catchUp') ? { catchUp: true } : {}) }
      : act === 'approval'
        ? { previewBasis: text(fd, 'basis') }
        : {};
  const r = await api(RecurringRoutine, `/v1/recurring-routines/${enc(routineId)}/${act}`, {
    method: 'POST',
    tenantId,
    body,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(recordPath(tenantId, companyId, routineId));
  revalidatePath(listPath(tenantId, companyId));
  if (!r.ok) {
    const s = fromProblem(r.problem, {});
    if (r.problem.code === 'routine_preview_stale') s.error = staleText;
    return s;
  }
  return {
    done: {
      pause: 'Paused. No occurrence starts until it is resumed.',
      resume: 'Resumed.',
      cancel: 'Cancelled. No further occurrence will start.',
      approval: 'Approved in your name. The schedule is enabled.',
    }[act],
  };
}
