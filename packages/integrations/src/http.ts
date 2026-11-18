import { createHash } from 'node:crypto';
import { methodForMessage, pathAllowed, pathForMessage } from '@aicos/domain';
import { guardedRequest, OutboundError, type NetPolicy } from './net.js';

/**
 * Scoped REST integration (INT-005): one connection is a base URL plus a list of allowed path
 * globs. A call names a method, a path relative to the base URL (checked against the globs) and an
 * optional JSON body; it never reaches another host or path.
 */
export interface HttpConnectionConfig {
  baseUrl: string;
  allowedPaths: string[];
}

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export class ScopeRefused extends Error {}

export interface ScopedCall {
  method: HttpMethod;
  /** Path relative to the base URL, e.g. `/v1/orders/42`. */
  path: string;
  query?: Record<string, string> | undefined;
  body?: unknown;
}

/** Validates a call against the connection scope and returns the exact URL it will reach. */
export function scopedUrl(config: HttpConnectionConfig, call: ScopedCall): string {
  if (!(HTTP_METHODS as readonly string[]).includes(call.method))
    throw new ScopeRefused(`method ${methodForMessage(call.method)} is not supported`);
  if (!pathAllowed(call.path, config.allowedPaths))
    throw new ScopeRefused(`path ${pathForMessage(call.path)} is not allowed on this connection`);
  const base = new URL(config.baseUrl);
  const prefix = base.pathname.replace(/\/+$/, '');
  const u = new URL(base.origin);
  u.pathname = `${prefix}${call.path}`;
  for (const [k, v] of Object.entries(call.query ?? {})) u.searchParams.append(k, v);
  // The URL parser must not have changed the path (normalization, stripping, encoding): the
  // path that is sent is exactly the path that was checked, and it is checked again.
  const sent = u.pathname.startsWith(`${prefix}/`) ? u.pathname.slice(prefix.length) : null;
  if (sent !== call.path || !pathAllowed(sent, config.allowedPaths))
    throw new ScopeRefused(
      'the path changes when normalized; it is not allowed on this connection',
    );
  return u.toString();
}

export interface ScopedResult {
  status: number;
  contentType: string | null;
  body: string;
  truncated: boolean;
  sha256: string;
}

export async function scopedHttpRequest(opts: {
  config: HttpConnectionConfig;
  call: ScopedCall;
  token: string | null;
  policy: NetPolicy;
  timeoutMs?: number;
}): Promise<ScopedResult> {
  const url = scopedUrl(opts.config, opts.call);
  const hasBody = opts.call.method !== 'GET' && opts.call.body !== undefined;
  const res = await guardedRequest({
    url,
    method: opts.call.method,
    headers: {
      accept: 'application/json, text/plain;q=0.9, */*;q=0.1',
      'user-agent': 'aicos-integrations',
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
    },
    ...(hasBody ? { body: JSON.stringify(opts.call.body) } : {}),
    policy: opts.policy,
    overflow: 'truncate',
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  });
  return {
    status: res.status,
    contentType: res.headers['content-type'] ?? null,
    body: res.body.toString('utf8'),
    truncated: res.truncated,
    sha256: `sha256:${createHash('sha256').update(res.body).digest('hex')}`,
  };
}

/** Checks that the base URL is reachable under the policy (any HTTP answer counts). */
export async function probeHttpConnection(opts: {
  config: HttpConnectionConfig;
  token: string | null;
  policy: NetPolicy;
}): Promise<{ host: string; status: number }> {
  const base = new URL(opts.config.baseUrl);
  const res = await guardedRequest({
    url: base.toString(),
    method: 'GET',
    headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
    policy: opts.policy,
    overflow: 'truncate',
    maxBytes: 1024,
  });
  if (res.status === 401 || res.status === 403)
    throw new OutboundError(`the service refused the credential (HTTP ${res.status})`, false);
  return { host: base.host, status: res.status };
}
