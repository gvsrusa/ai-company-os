import { z } from 'zod';
import {
  MCP_SKIP_REASON_LABELS,
  type McpConnectionOAuth,
  type McpIntakeCandidate,
  type McpIntakeSources,
  type McpTransportTestOutcome,
} from '@aicos/contracts';

/** Cowork 07c (ADR-0224): pure view logic for the MCP intake page. */

export const TRANSPORT_LABELS: Record<string, string> = {
  streamable_http: 'Streamable HTTP',
  sse: 'SSE',
  stdio: 'stdio (command)',
  websocket: 'WebSocket',
  unknown: 'Unknown',
};

export function transportLabel(t: McpIntakeCandidate['transport']): string {
  return t ? (TRANSPORT_LABELS[t] ?? t) : '—';
}

/** The outcome column: what happens to this row if the reviewer confirms. */
export function outcome(c: McpIntakeCandidate): { status: string; text: string; reason: string } {
  if (c.disposition === 'importable') {
    return {
      status: 'active',
      text: 'Imports',
      reason: c.requiresPrivateNetwork
        ? `${c.detail} Reaches a private or loopback network.`
        : c.detail,
    };
  }
  return {
    status: 'failed',
    text: 'Skipped',
    reason: `${c.reason ? MCP_SKIP_REASON_LABELS[c.reason] : 'Skipped'}. ${c.detail}`,
  };
}

/** How the transport test of a created connection reads. */
export function testLine(t: McpTransportTestOutcome, when: (iso: string) => string): string {
  if (t.outcome === 'succeeded') {
    const n = t.tools.length;
    return `Reached over Streamable HTTP${t.server ? ` (${t.server})` : ''}${t.checkedAt ? ` ${when(t.checkedAt)}` : ''}; listed ${n} tool${n === 1 ? '' : 's'}.`;
  }
  if (t.outcome === 'failed') {
    return `The handshake or tool discovery failed${t.error ? `: ${t.error}` : '.'}`;
  }
  return 'Not tested yet. A definition that parses is not a working server.';
}

export function authorizationLine(o: McpConnectionOAuth | null): { status: string; text: string } {
  if (!o) return { status: 'pending', text: 'Unknown' };
  if (o.status === 'authorized') return { status: 'active', text: 'Authorized' };
  if (o.status === 'revoked') return { status: 'revoked', text: 'Revoked' };
  return { status: 'pending', text: 'Not authorized' };
}

export function revocationLine(o: McpConnectionOAuth | null): string | null {
  const r = o?.lastRevocation;
  if (!r) return null;
  const provider = {
    pending: 'provider cleanup has not run yet',
    revoked: 'the provider revoked the token',
    failed: `provider cleanup failed after ${r.attempts} attempt${r.attempts === 1 ? '' : 's'}${r.lastError ? ` (${r.lastError})` : ''}; revoke again to retry`,
    not_supported: 'the provider offers no revocation endpoint',
  }[r.providerDisposition];
  return `Local credentials were invalidated; ${provider}.`;
}

/** The detected-configuration sources a preview may read now, and why the others cannot. */
export function sourceLine(s: McpIntakeSources['items'][number]): string {
  switch (s.state) {
    case 'fresh':
      return `Fresh report with ${s.entryCount ?? 0} definition${s.entryCount === 1 ? '' : 's'}.`;
    case 'stale':
      return 'Its last report expired. Nothing detected earlier is imported.';
    case 'never_reported':
      return 'Opted in; no report has arrived yet.';
    case 'not_opted_in':
      return 'Not opted in to report MCP configuration.';
    case 'revoked':
      return 'This installation or its pool is revoked.';
  }
}

/** The `state` parameter the web callback will receive, read from the authorization URL. */
export function stateOf(authorizationUrl: string): string | null {
  try {
    return new URL(authorizationUrl).searchParams.get('state');
  } catch {
    return null;
  }
}

/** Where a person lands after the authorization server sends them back. */
export function returnHref(
  base: string,
  review: string | null,
  connection: string,
  result: string,
): string {
  const q = new URLSearchParams();
  if (review) q.set('review', review);
  q.set('connection', connection);
  q.set('oauth', result);
  return `${base}?${q.toString()}#conn-${connection}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isUuid = (s: string | undefined | null): s is string => !!s && UUID.test(s);

/** Plain words for the oauth result codes the callback route puts in the URL. */
export function oauthNotice(
  code: string | undefined,
): { tone: 'ok' | 'error'; text: string } | null {
  if (!code) return null;
  if (code === 'granted')
    return { tone: 'ok', text: 'Authorized. Test the transport to see what the server offers.' };
  const known: Record<string, string> = {
    mcp_oauth_state_replayed: 'That authorization response was already used. Nothing changed.',
    mcp_oauth_state_expired: 'The authorization took too long and expired. Authorize again.',
    mcp_oauth_wrong_actor: 'Someone else started that authorization; only they can complete it.',
    mcp_oauth_wrong_connection: 'That authorization belongs to a different connection.',
    mcp_oauth_wrong_issuer:
      'The response came from a different authorization server than expected. Nothing was stored.',
    mcp_oauth_denied: 'The authorization server did not authorize this connection.',
    mcp_oauth_exchange_failed:
      'The authorization code could not be exchanged for a token. Nothing was stored.',
    mcp_oauth_state_invalid: 'That authorization response does not match an authorization here.',
    missing: 'The authorization server returned without a code. Authorize again.',
  };
  return { tone: 'error', text: known[code] ?? 'The authorization did not complete. Try again.' };
}

/** Routes the browser's return from the authorization server to one connection. */
export const OAUTH_COOKIE = 'aicos_mcp_oauth';

/** The cookie the callback route reads (strict: anything else is ignored). */
export const OAuthCookie = z
  .object({
    connectionId: z.uuid(),
    reviewId: z.uuid().nullable(),
    attemptId: z.uuid(),
  })
  .strict();

/** Whether a review can still be applied (the API checks again). */
export const isLive = (iso: string): boolean => new Date(iso).getTime() > Date.now();
