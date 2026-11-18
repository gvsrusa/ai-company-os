import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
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

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

const PRIVATE = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  PRIVATE.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  // ::/96 IPv4-compatible (deprecated) addresses; ::1 is classified as loopback first.
  ['::', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const)
  PRIVATE.addSubnet(net, prefix, 'ipv6');

/** Classifies one IP address (IPv4-mapped IPv6 addresses are judged by their IPv4 part). */
export function classifyAddress(address: string): AddressClass {
  const family = isIP(address);
  if (family === 0) return 'private';
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped?.[1]) return classifyAddress(mapped[1]);
    if (/^::ffff:/i.test(address)) return 'private';
  }
  const type = family === 4 ? 'ipv4' : 'ipv6';
  if (LOOPBACK.check(address, type)) return 'loopback';
  if (PRIVATE.check(address, type)) return 'private';
  return 'public';
}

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
const dnsResolve: Resolver = (host) =>
  new Promise<LookupAddress[]>((resolve, reject) =>
    dnsLookup(host, { all: true }, (err, list) =>
      err ? reject(new OutboundError('could not resolve the target host', true)) : resolve(list),
    ),
  );

/** Resolves a host and checks every address it resolves to (any refused address refuses all). */
export async function resolveAllowed(
  host: string,
  policy: NetPolicy,
  opts: { plainHttp?: boolean; resolver?: Resolver } = {},
): Promise<LookupAddress[]> {
  const bare = host.replace(/^\[|\]$/g, '');
  const addresses = isIP(bare)
    ? [{ address: bare, family: isIP(bare) }]
    : await (opts.resolver ?? dnsResolve)(bare);
  if (addresses.length === 0) throw new OutboundError('could not resolve the target host', true);
  for (const a of addresses) assertAddressAllowed(a.address, policy);
  // Plain http only to non-public addresses the policy admits (a local or private service),
  // decided on the same resolution the socket connects with.
  if (opts.plainHttp && addresses.some((a) => classifyAddress(a.address) === 'public'))
    throw new NetworkRefused('public targets must use https');
  return addresses;
}

function guardedLookup(policy: NetPolicy, plainHttp: boolean, resolver?: Resolver): LookupFunction {
  return (hostname, options, callback) => {
    resolveAllowed(hostname, policy, { plainHttp, ...(resolver ? { resolver } : {}) }).then(
      (list) => {
        const [first] = list;
        if (options.all) callback(null, list);
        else if (first) callback(null, first.address, first.family);
      },
      (e: Error) => callback(Object.assign(e, { code: 'EAICOS_REFUSED' }), '', 0),
    );
  };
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
  const plainHttp = u.protocol === 'http:';
  // Literal addresses are checked here (no lookup happens for them); names inside the socket's
  // own lookup, which also decides the plain-http allowance on that same resolution.
  if (isIP(host)) await resolveAllowed(host, req.policy, { plainHttp });
  const timeoutMs = req.timeoutMs ?? INTEGRATION_TIMEOUT_MS;
  const maxBytes = req.maxBytes ?? INTEGRATION_RESPONSE_CAP_BYTES;
  const mod = u.protocol === 'https:' ? https : http;
  const body = req.body === undefined ? undefined : Buffer.from(req.body);
  return new Promise<GuardedResponse>((resolve, reject) => {
    const r = mod.request(
      u,
      {
        method: req.method,
        headers: {
          ...(req.headers ?? {}),
          ...(body ? { 'content-length': String(body.length) } : {}),
        },
        lookup: guardedLookup(req.policy, plainHttp, req.resolver),
        agent: false,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        res.on('data', (c: Buffer) => {
          if (truncated) return;
          if (size + c.length > maxBytes) {
            if (req.overflow !== 'truncate') {
              res.destroy();
              reject(new OutboundError(`the response is larger than ${maxBytes} bytes`, false));
              return;
            }
            chunks.push(c.subarray(0, maxBytes - size));
            size = maxBytes;
            truncated = true;
            res.destroy();
            finish();
            return;
          }
          chunks.push(c);
          size += c.length;
        });
        const finish = () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers))
            if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : v;
          resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks), truncated });
        };
        res.on('end', () => {
          if (!truncated) finish();
        });
        res.on('error', (e) => {
          if (!truncated) reject(new OutboundError(e.message, true));
        });
      },
    );
    const timer = setTimeout(() => {
      r.destroy(new OutboundError(`no response within ${timeoutMs} ms`, true));
    }, timeoutMs);
    r.on('timeout', () => r.destroy(new OutboundError(`no response within ${timeoutMs} ms`, true)));
    r.on('close', () => clearTimeout(timer));
    r.on('error', (e: Error & { code?: string }) => {
      clearTimeout(timer);
      if (e instanceof NetworkRefused || e instanceof OutboundError) reject(e);
      else if (e.code === 'EAICOS_REFUSED') reject(new NetworkRefused(e.message));
      else reject(new OutboundError(`connection failed: ${e.code ?? e.message}`, true));
    });
    if (body) r.write(body);
    r.end();
  });
}
