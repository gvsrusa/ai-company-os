import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { Problem, VersionComparison } from '@aicos/contracts';
import { plainMessage } from '../components/messages';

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
  /** With `done`: per-version impact rows shown under the message (ADR-0066, ADR-0070). */
  versions?: { caption: string; rows: z.infer<typeof VersionComparison>[] };
  /** With `error`: where the person fixes its cause (for example, connecting an integration). */
  fix?: { href: string; label: string };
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
  // The API reports nested paths ("blockedTaskIds.0", "config.baseUrl"); forms name fields by
  // the first segment. An error no submitted field can show is reported at the form level, so
  // nothing is silently dropped and focus lands on the message instead of nowhere.
  const fieldErrors: Record<string, string> = {};
  const unmatched: string[] = [];
  for (const e of p.errors ?? []) {
    const message = plainMessage(e.message);
    const field = e.path.split('.')[0] ?? '';
    if (field && Object.hasOwn(values, field)) fieldErrors[field] ??= message;
    else if (!unmatched.includes(message)) unmatched.push(message);
  }
  if (p.code === 'idempotency_key_reuse') {
    return {
      error:
        'This form was already submitted with different values. Submit again to send it as a new request.',
      nextKey: randomUUID(),
      values,
    };
  }
  const parts = [...unmatched];
  if (Object.keys(fieldErrors).length) parts.push('Fix the highlighted fields and try again.');
  return {
    error: parts.length ? parts.join(' ') : (GENERAL[p.code] ?? p.detail),
    fieldErrors,
    nextKey: randomUUID(),
    values,
  };
}
