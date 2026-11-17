import { randomUUID } from 'node:crypto';
import type { Problem } from '@aicos/contracts';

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
}

export const text = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === 'string' ? v : '';
};

export function fromProblem(p: Problem, values: Record<string, string>): FormState {
  const fieldErrors: Record<string, string> = {};
  for (const e of p.errors ?? []) if (!fieldErrors[e.path]) fieldErrors[e.path] = e.message;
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
