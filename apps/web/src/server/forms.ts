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
    error: Object.keys(fieldErrors).length ? 'Fix the highlighted fields and try again.' : p.detail,
    fieldErrors,
    nextKey: randomUUID(),
    values,
  };
}
