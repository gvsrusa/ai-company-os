import { randomUUID } from 'node:crypto';
import type { Problem } from '@aicos/contracts';
import { plainMessage } from '@/components/messages';

export interface FormState {
  error?: string;
  fieldErrors?: Record<string, string>;
  /** Server's current record after a version conflict, shown so the user decides consciously. */
  conflict?: { name: string; status: string; version: number };
  /** Fresh idempotency key for the next attempt after a rejected submission. */
  nextKey?: string;
  values?: Record<string, string>;
  /** Success message for forms that stay on the page. */
  done?: string;
  /**
   * After a 412: the record as it is now on the server, so the person compares before retrying
   * (the page re-renders with the new version bound to the form).
   */
  current?: { title: string; version: number; fields: { label: string; value: string }[] };
  /** A destructive action waits for a second, explicit submission with this explanation. */
  confirm?: string;
  /** A value the server returns exactly once (a token); shown now and never again. */
  once?: { label: string; value: string; help: string };
}

export const STALE =
  'This record changed since you opened it. Its current values are shown below and the form now edits that version; review them and submit again.';

/**
 * Problems whose API detail is technical or absent get one plain sentence here, so every action
 * reports them the same way. Other codes (conflict, forbidden…) keep the API's own explanation.
 */
const GENERAL: Record<string, string> = {
  precondition_failed:
    'This record changed since you opened it. Reload the page to see the latest version, then try again.',
  precondition_required: 'Reload the page and try again: this form is out of date.',
  rate_limited: 'Too many requests. Wait a moment, then try again.',
  internal_error: 'Something went wrong on our side and nothing was saved. Try again.',
  payload_too_large: 'That is too large to save. Shorten it and try again.',
};

/** True when the second, explicit confirmation submission is present. */
export const confirmed = (fd: FormData) => fd.get('confirmed') === 'yes';

export const text = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === 'string' ? v : '';
};

export function fromProblem(p: Problem, values: Record<string, string>): FormState {
  const fieldErrors: Record<string, string> = {};
  for (const e of p.errors ?? [])
    if (!fieldErrors[e.path]) fieldErrors[e.path] = plainMessage(e.message);
  if (p.code === 'idempotency_key_reuse') {
    return {
      error:
        'This form was already submitted with different values. Submit again to send it as a new request.',
      nextKey: randomUUID(),
      values,
    };
  }
  return {
    error: Object.keys(fieldErrors).length
      ? 'Fix the highlighted fields and try again.'
      : (GENERAL[p.code] ?? p.detail),
    fieldErrors,
    nextKey: randomUUID(),
    values,
  };
}
