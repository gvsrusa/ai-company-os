import { NativeScopedCall, probeRestConnection } from '@aicos/backend-native';
import { INTEGRATION_TIMEOUT_MS, methodForMessage, pathForMessage } from '@aicos/domain';
import { NetworkRefused, OutboundError, outboundTransport, type NetPolicy } from './net.js';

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

function prepare(config: HttpConnectionConfig, call: ScopedCall): NativeScopedCall {
  if (typeof call.method !== 'string')
    throw new ScopeRefused(`method ${methodForMessage(call.method)} is not supported`);
  try {
    return new NativeScopedCall(
      config.baseUrl,
      config.allowedPaths,
      call.method,
      call.path,
      Object.entries(call.query ?? {}).map(([key, value]) => ({ key, value })),
    );
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    switch (e.message) {
      case 'method':
        throw new ScopeRefused(`method ${methodForMessage(call.method)} is not supported`);
      case 'path':
        throw new ScopeRefused(
          `path ${pathForMessage(call.path)} is not allowed on this connection`,
        );
      case 'normalized':
        throw new ScopeRefused(
          'the path changes when normalized; it is not allowed on this connection',
        );
      case 'base':
        throw new TypeError('Invalid URL', { cause: e });
      default:
        throw e;
    }
  }
}

export function scopedUrl(config: HttpConnectionConfig, call: ScopedCall): string {
  return prepare(config, call).url;
}

function check(reply: Awaited<ReturnType<NativeScopedCall['send']>>): void {
  if (reply.failure === 'url') throw new TypeError('Invalid URL');
  if (reply.failure === 'refused') throw new NetworkRefused(reply.message);
  if (reply.failure)
    throw new OutboundError(reply.message ?? 'connection failed', reply.failure === 'transient');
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
  const call = prepare(opts.config, opts.call);
  const hasJson = opts.call.method !== 'GET' && opts.call.body !== undefined;
  const json = hasJson ? JSON.stringify(opts.call.body) : undefined;
  const res = await call.send(outboundTransport(), {
    ...opts.policy,
    token: opts.token,
    hasJson,
    ...(json !== undefined ? { json } : {}),
    timeoutMs: opts.timeoutMs || INTEGRATION_TIMEOUT_MS,
  });
  check(res);
  return {
    status: res.status,
    contentType: res.contentType ?? null,
    body: res.body,
    truncated: res.truncated,
    sha256: res.sha256,
  };
}

/** Checks that the base URL is reachable under the policy (any HTTP answer counts). */
export async function probeHttpConnection(opts: {
  config: HttpConnectionConfig;
  token: string | null;
  policy: NetPolicy;
}): Promise<{ host: string; status: number }> {
  const res = await probeRestConnection(
    outboundTransport(),
    opts.config.baseUrl,
    opts.policy.allowLoopback,
    opts.policy.allowPrivate,
    opts.token,
  );
  check(res);
  if (res.host === undefined) throw new OutboundError('the service did not report its host', false);
  return { host: res.host, status: res.status };
}
