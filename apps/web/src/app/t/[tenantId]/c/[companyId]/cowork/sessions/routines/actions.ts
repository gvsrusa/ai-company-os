'use server';
import {
  RecurringRoutine,
  RoutineDraftPreview,
  RoutineRunNowResult,
  type RoutineDraftTerms,
} from '@aicos/contracts';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { micros } from '../../../routines/model';
import { presetChoice } from './model';

const enc = encodeURIComponent;
const pagePath = (t: string, c: string, s: string) =>
  `/t/${t}/c/${c}/cowork/sessions/routines?session=${enc(s)}`;

export type DraftPreviewState = FormState & {
  preview?: RoutineDraftPreview;
  /** The exact terms the preview was computed from; approval sends them back unchanged. */
  terms?: RoutineDraftTerms;
};

const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const STALE_TEXT =
  'Something the preview showed changed (a selected message, policy, employee, route, spend authorization or upcoming times). Nothing was saved. Preview again before approving.';

/**
 * Cowork 19c (ADR-0231 addendum 2): preview a routine of this conversation from a preset and,
 * optionally, selected and redacted messages. Nothing is stored.
 */
export async function previewDraftAction(
  tenantId: string,
  sessionId: string,
  _p: DraftPreviewState,
  fd: FormData,
): Promise<DraftPreviewState> {
  const keys = [
    'title',
    'instruction',
    'agentId',
    'presetId',
    'minute',
    'time',
    'weekday',
    'expression',
    'timeZone',
    'endsLocal',
    'missedTrigger',
    'contextKind',
    'pinnedRevision',
    'occurrenceCap',
    'cumulativeCap',
    'history',
  ] as const;
  const values = Object.fromEntries(keys.map((k) => [k, text(fd, k)])) as Record<
    (typeof keys)[number],
    string
  >;
  const fieldErrors: Record<string, string> = {};
  const preset = presetChoice(values);
  if (!preset.ok) fieldErrors[preset.field] = preset.message;
  let messages: { messageId: string; redactions: { start: number; end: number }[] }[] = [];
  try {
    messages = values.history ? JSON.parse(values.history) : [];
  } catch {
    fieldErrors.history = 'Select the messages again.';
  }
  if (!values.instruction.trim() && messages.length === 0)
    fieldErrors.instruction = 'Write an instruction or select messages to seed it.';
  if (!LOCAL.test(values.endsLocal.slice(0, 16)))
    fieldErrors.endsLocal = 'Choose when the authority ends.';
  const occurrence = micros(values.occurrenceCap || '0');
  const cumulative = micros(values.cumulativeCap || '0');
  if (occurrence === null || occurrence > 1_000_000)
    fieldErrors.occurrenceCap = 'Enter an amount from 0 to 1.00 dollars.';
  if (cumulative === null || cumulative > 100_000_000)
    fieldErrors.cumulativeCap = 'Enter an amount from 0 to 100.00 dollars.';
  else if (occurrence !== null && cumulative < occurrence)
    fieldErrors.cumulativeCap = 'The total cap must be at least the per-occurrence cap.';
  const pinned = values.contextKind === 'pinned';
  const revision = Number(values.pinnedRevision);
  if (pinned && (values.pinnedRevision === '' || !Number.isInteger(revision) || revision < 0))
    fieldErrors.pinnedRevision = 'Enter the conversation revision to pin.';
  if (Object.keys(fieldErrors).length || !preset.ok)
    return { error: 'Fix the highlighted fields and try again.', fieldErrors, values };
  const terms: RoutineDraftTerms = {
    agentId: values.agentId,
    title: values.title,
    ...(values.instruction.trim() ? { instruction: values.instruction } : {}),
    preset: preset.choice,
    ...(messages.length ? { history: { messages } } : {}),
    timeZone: values.timeZone.trim(),
    // ponytail: the end is entered as a UTC wall time, as on 19b's editor.
    endsAt: new Date(`${values.endsLocal.slice(0, 16)}:00Z`).toISOString(),
    missedTrigger: values.missedTrigger === 'catch_up_once' ? 'catch_up_once' : 'skip',
    context:
      values.contextKind === 'latest'
        ? { kind: 'continuing', boundary: 'latest' }
        : pinned
          ? { kind: 'continuing', boundary: 'pinned', pinnedRevision: revision }
          : { kind: 'fresh' },
    occurrenceCapMicros: occurrence ?? 0,
    cumulativeCapMicros: cumulative ?? 0,
  };
  const r = await api(
    RoutineDraftPreview,
    `/v1/cowork-sessions/${enc(sessionId)}/routine-drafts/preview`,
    { method: 'POST', tenantId, body: terms, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, values);
  return { preview: r.data, terms, values };
}

/** Approve exactly the previewed routine; any change since the preview is refused as stale. */
export async function approveDraftAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  let terms: unknown;
  try {
    terms = JSON.parse(text(fd, 'terms'));
  } catch {
    return { error: 'Preview the routine again, then approve it.' };
  }
  const r = await api(RecurringRoutine, `/v1/cowork-sessions/${enc(sessionId)}/routine-drafts`, {
    method: 'POST',
    tenantId,
    body: { ...(terms as object), previewBasis: text(fd, 'basis') },
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/c/${companyId}/cowork/sessions/routines`);
  if (!r.ok) {
    const s = fromProblem(r.problem, {});
    if (r.problem.code === 'routine_preview_stale') s.error = STALE_TEXT;
    return s;
  }
  redirect(`${pagePath(tenantId, companyId, sessionId)}#routine-${r.data.id}`);
}

/** Start one manual occurrence of the revision the person saw; the schedule does not move. */
export async function runNowAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  routineId: string,
  revision: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(RoutineRunNowResult, `/v1/recurring-routines/${enc(routineId)}/run-now`, {
    method: 'POST',
    tenantId,
    body: { revision },
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/c/${companyId}/cowork/sessions/routines`);
  if (!r.ok) {
    const s = fromProblem(r.problem, {});
    if (r.problem.code === 'routine_terms_changed')
      s.error =
        'The routine changed since this page loaded (revised, paused, ended or cancelled). Nothing started. Reload the page to see it now.';
    return s;
  }
  const o = r.data.occurrence;
  return {
    done:
      o.state === 'fired'
        ? 'Started. The task is queued; the next scheduled trigger did not move.'
        : `Not started: ${o.reason ?? 'refused'} It is recorded in the ledger.`,
  };
}
