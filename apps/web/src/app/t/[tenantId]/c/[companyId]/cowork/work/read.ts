import type { ApiResult } from '@/server/api';

/**
 * Cowork 03: a read the screen must tell apart. An empty successful read (`ok` with no rows), a
 * denied or missing record (`denied`), a page link from another session or filter (`stale`) and a
 * failed read (`unavailable`) each render their own state, never one another's.
 */
export type Read<T> =
  { kind: 'ok'; data: T } | { kind: 'denied' } | { kind: 'stale' } | { kind: 'unavailable' };

export function classify<T>(r: ApiResult<T>): Read<T> {
  if (r.ok) return { kind: 'ok', data: r.data };
  if (r.status === 400 && r.problem.code === 'invalid_cursor') return { kind: 'stale' };
  if (r.status === 401 || r.status === 403 || r.status === 404) return { kind: 'denied' };
  return { kind: 'unavailable' };
}

/**
 * Runs a BFF read and classifies it; a thrown error (network, an unparseable response) is a
 * failed read. `rethrow` re-raises framework control flow (sign-in redirects).
 */
export async function attempt<T>(
  read: () => Promise<ApiResult<T>>,
  rethrow: (e: unknown) => void,
): Promise<Read<T>> {
  try {
    return classify(await read());
  } catch (e) {
    rethrow(e);
    return { kind: 'unavailable' };
  }
}
