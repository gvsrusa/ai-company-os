import type { LookupAddress } from 'node:dns';
import { getCACertificates } from 'node:tls';
import { isIP } from 'node:net';
import {
  classifyIntegrationAddress,
  NativeOutboundTransport,
  resolveIntegrationHost,
} from '@aicos/backend-native';
import { INTEGRATION_RESPONSE_CAP_BYTES, INTEGRATION_TIMEOUT_MS } from '@aicos/domain';

/**
 * Outbound network guard for integrations (SSRF, ADR-0036).
 *
 * Every outbound integration call goes through `guardedRequest`: the host is resolved, every
 * address is classified, and the socket connects only to an address the policy admits (the check
 * runs inside the connection's own DNS lookup, so a second resolution cannot swap in another
 * address). Redirects are never followed, responses are capped and calls time out.
 */
export type AddressClass = 'public' | 'loopback' | 'private';

export const classifyAddress = classifyIntegrationAddress;

export interface NetPolicy {
  /** Loopback addresses (127/8, ::1) are reachable. */
  allowLoopback: boolean;
  /** Private, link-local and other non-public ranges are reachable. */
  allowPrivate: boolean;
}

/**
 * A connection reaches loopback and private addresses only when an owner marked it
 * allowPrivateNetwork AND the deployment flag ALLOW_LOOPBACK_INTEGRATION_TARGETS is on.
 */
export function connectionNetPolicy(
  allowPrivateNetwork: boolean,
  loopbackFlag: boolean,
): NetPolicy {
  const open = allowPrivateNetwork && loopbackFlag;
  return { allowLoopback: open, allowPrivate: open };
}

/** Event subscription targets: public addresses, plus loopback when the deployment flag is on. */
export function subscriptionNetPolicy(loopbackFlag: boolean): NetPolicy {
  return { allowLoopback: loopbackFlag, allowPrivate: false };
}

export class NetworkRefused extends Error {}
export class OutboundError extends Error {
  constructor(
    message: string,
    /** Timeouts, resets and DNS failures: the target may work later. */
    readonly transient: boolean,
  ) {
    super(message);
  }
}

function admits(cls: AddressClass, policy: NetPolicy): boolean {
  return (
    cls === 'public' ||
    (cls === 'loopback' && policy.allowLoopback) ||
    (cls === 'private' && policy.allowPrivate)
  );
}

/** Throws NetworkRefused unless the policy admits the address. */
export function assertAddressAllowed(address: string, policy: NetPolicy): void {
  const cls = classifyAddress(address);
  // The message names the class only: resolved addresses are not disclosed to callers.
  if (!admits(cls, policy))
    throw new NetworkRefused(`the target is a ${cls} address, which integrations may not reach`);
}

/** Resolves a host name to all of its addresses (injectable for tests). */
export type Resolver = (host: string) => Promise<LookupAddress[]>;
/** Resolves a host and checks every address it resolves to (any refused address refuses all). */
export async function resolveAllowed(
  host: string,
  policy: NetPolicy,
  opts: { plainHttp?: boolean; resolver?: Resolver } = {},
): Promise<LookupAddress[]> {
  const bare = host.replace(/^\[|\]$/g, '');
  const family = isIP(bare);
  if (!family && !opts.resolver) {
    const result = await resolveIntegrationHost(
      bare,
      policy.allowLoopback,
      policy.allowPrivate,
      !!opts.plainHttp,
    );
    if (result.failure) {
      if (result.refused) throw new NetworkRefused(result.failure);
      throw new OutboundError(result.failure, true);
    }
    return result.addresses;
  }
  const addresses =
    !family && opts.resolver ? await opts.resolver(bare) : [{ address: bare, family }];
  if (addresses.length === 0) throw new OutboundError('could not resolve the target host', true);
  for (const a of addresses) assertAddressAllowed(a.address, policy);
  // Plain http only to non-public addresses the policy admits (a local or private service),
  // decided on the same resolution the socket connects with.
  if (opts.plainHttp && addresses.some((a) => classifyAddress(a.address) === 'public'))
    throw new NetworkRefused('public targets must use https');
  return addresses;
}

export interface GuardedResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  /** The body was cut at the cap. */
  truncated: boolean;
}

export interface GuardedRequest {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  policy: NetPolicy;
  timeoutMs?: number;
  maxBytes?: number;
  /** `error` rejects an oversized response; `truncate` returns the first maxBytes. */
  overflow?: 'error' | 'truncate';
  /** Host resolution (tests); default: the system resolver. */
  resolver?: Resolver;
}

let transport: NativeOutboundTransport | undefined;
export function outboundTransport(): NativeOutboundTransport {
  return (transport ??= new NativeOutboundTransport(getCACertificates('default')));
}

/**
 * Performs one HTTP(S) request under the network policy. Never follows redirects (a 3xx is
 * returned as is), aborts after the timeout, and caps the response body.
 */
export async function guardedRequest(req: GuardedRequest): Promise<GuardedResponse> {
  let u: URL;
  try {
    u = new URL(req.url);
  } catch {
    throw new NetworkRefused('the target URL is not valid');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    throw new NetworkRefused('only http and https targets are supported');
  if (u.username || u.password) throw new NetworkRefused('credentials in URLs are not allowed');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const timeoutMs = req.timeoutMs ?? INTEGRATION_TIMEOUT_MS;
  const maxBytes = req.maxBytes ?? INTEGRATION_RESPONSE_CAP_BYTES;
  let resolved: string[] | undefined;
  let remaining = timeoutMs;
  if (req.resolver && !isIP(host)) {
    const started = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answers = await Promise.race([
        req.resolver(host),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new OutboundError(`no response within ${timeoutMs} ms`, true)),
            timeoutMs,
          );
        }),
      ]);
      resolved = answers.map((a) => a.address);
    } finally {
      clearTimeout(timer);
    }
    remaining = Math.max(0, Math.ceil(timeoutMs - (performance.now() - started)));
  }
  const res = await outboundTransport().send({
    url: u.href,
    method: req.method,
    headers: Object.entries(req.headers ?? {}).map(([name, value]) => ({ name, value })),
    ...(req.body === undefined ? {} : { body: Buffer.from(req.body) }),
    allowLoopback: req.policy.allowLoopback,
    allowPrivate: req.policy.allowPrivate,
    timeoutMs: remaining,
    maxBytes,
    truncate: req.overflow === 'truncate',
    ...(resolved ? { resolved } : {}),
  });
  if (res.failure === 'refused') throw new NetworkRefused(res.message);
  if (res.failure)
    throw new OutboundError(res.message ?? 'connection failed', res.failure === 'transient');
  return { status: res.status, headers: res.headers, body: res.body, truncated: res.truncated };
}
