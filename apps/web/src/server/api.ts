import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { z } from 'zod';
import { Problem } from '@aicos/contracts';
import { webEnv } from './env';
import { readSession, writeSession, type Session } from './session';
import { refreshSession } from './oidc';

export type ApiResult<T> =
  { ok: true; status: number; data: T } | { ok: false; status: number; problem: Problem };

export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  tenantId?: string;
  ifMatch?: number;
  idempotencyKey?: string;
  /** Extra request headers that bind a write to what was reviewed (ADR-0240). */
  headers?: Record<string, string>;
  /** True inside Server Actions/Route Handlers, where refreshed cookies can be written. */
  canWriteCookies?: boolean;
}

async function loginRedirect(): Promise<never> {
  const h = await headers();
  const path = h.get('x-aicos-path') ?? '/';
  redirect(`/auth/login?returnTo=${encodeURIComponent(path)}`);
}

/** Returns a usable session, refreshing tokens when allowed; otherwise sends the user to login. */
export async function requireSession(canWriteCookies = false): Promise<Session> {
  const jar = await cookies();
  let s = await readSession(jar);
  if (!s) return loginRedirect();
  if (s.accessExpiresAt - 30 <= Math.floor(Date.now() / 1000)) {
    if (!canWriteCookies) return loginRedirect(); // proxy.ts refreshes before rendering
    const next = await refreshSession(s);
    if (!next) return loginRedirect();
    await writeSession(jar, next);
    s = next;
  }
  return s;
}

/**
 * Calls the control-plane API with the session's bearer token (BFF, ADR-0016) and validates
 * the response against the shared contract. Errors come back as typed problem details.
 */
export async function api<S extends z.ZodType>(
  schema: S,
  path: string,
  opts: ApiOptions = {},
): Promise<ApiResult<z.infer<S>>> {
  const session = await requireSession(opts.canWriteCookies ?? false);
  const h: Record<string, string> = {
    Authorization: `Bearer ${session.accessToken}`,
    Accept: 'application/json',
  };
  if (opts.body !== undefined) h['Content-Type'] = 'application/json';
  if (opts.tenantId) h['X-Tenant-Id'] = opts.tenantId;
  if (opts.ifMatch !== undefined) h['If-Match'] = `"${opts.ifMatch}"`;
  if (opts.idempotencyKey) h['Idempotency-Key'] = opts.idempotencyKey;
  Object.assign(h, opts.headers);
  const res = await fetch(new URL(path, webEnv().API_BASE_URL), {
    method: opts.method ?? 'GET',
    headers: h,
    body: opts.body === undefined ? null : JSON.stringify(opts.body),
    cache: 'no-store',
  });
  if (res.status === 401) return loginRedirect();
  // 204 No Content parses as null (callers pass a schema that accepts it).
  const json: unknown = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.ok) return { ok: true, status: res.status, data: schema.parse(json) };
  const problem = Problem.safeParse(json);
  if (problem.success) return { ok: false, status: res.status, problem: problem.data };
  throw new Error(`API ${opts.method ?? 'GET'} ${path} failed with ${res.status}`);
}

/** Fetches raw artifact bytes through the BFF (the browser never holds an API token). */
export async function apiArtifact(
  tenantId: string,
  artifactId: string,
): Promise<{ ok: true; body: ArrayBuffer; contentType: string } | { ok: false; status: number }> {
  const session = await requireSession(false);
  const res = await fetch(
    new URL(`/v1/artifacts/${encodeURIComponent(artifactId)}`, webEnv().API_BASE_URL),
    {
      headers: { Authorization: `Bearer ${session.accessToken}`, 'X-Tenant-Id': tenantId },
      cache: 'no-store',
    },
  );
  if (!res.ok) return { ok: false, status: res.status };
  return {
    ok: true,
    body: await res.arrayBuffer(),
    contentType: res.headers.get('content-type') ?? 'application/octet-stream',
  };
}
