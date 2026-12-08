'use server';

import { unstable_rethrow } from 'next/navigation';
import {
  SessionMcpCleanupReceipt,
  SessionMcpSelectionView,
  type SessionMcpBasis,
  type SessionMcpMode,
} from '@aicos/contracts';
import { api } from '@/server/api';

/**
 * Cowork 07d (ADR-0224 addendum): the BFF calls of "Tools for this session". Each returns plain
 * data or a sentence for the person; the API decides every authorization again.
 */
export type Outcome<T> = { ok: true; data: T } | { ok: false; status: number; error: string };

const s$ = (sessionId: string) => `/v1/cowork-sessions/${encodeURIComponent(sessionId)}`;

function failed(status: number, code: string | undefined, detail: string | undefined) {
  if (status === 404) return 'This session or employee is no longer available to you.';
  if (status === 403)
    return 'Only the session’s owner or a manager who can start work changes its tools.';
  if (code === 'session_mcp_selection_ended')
    return 'The MCP configuration of this session has ended; its tools cannot change.';
  if (code === 'session_mcp_selection_stale')
    return 'The employee’s grant, the company policy or a server’s tools changed since you looked. Nothing changed: review the current tools and save again.';
  if (status === 412)
    return 'Someone changed this session’s tools since you looked. Nothing changed: review the current tools and save again.';
  return detail ?? 'The request failed. Nothing changed; try again.';
}

async function call<T>(run: () => Promise<Awaited<ReturnType<typeof api>>>): Promise<Outcome<T>> {
  try {
    const r = await run();
    if (r.ok) return { ok: true, data: r.data as T };
    return {
      ok: false,
      status: r.status,
      error: failed(r.status, r.problem.code, r.problem.detail),
    };
  } catch (e) {
    unstable_rethrow(e);
    return {
      ok: false,
      status: 0,
      error: 'No answer came back. Nothing is known to have changed; reload to check.',
    };
  }
}

export async function sessionToolsAction(
  tenantId: string,
  sessionId: string,
  agentId: string,
): Promise<Outcome<SessionMcpSelectionView>> {
  return call(() =>
    api(SessionMcpSelectionView, `${s$(sessionId)}/mcp-selection/${encodeURIComponent(agentId)}`, {
      tenantId,
    }),
  );
}

export async function saveSessionToolsAction(
  tenantId: string,
  sessionId: string,
  agentId: string,
  version: number,
  body: { mode: SessionMcpMode; tools: string[]; basis: SessionMcpBasis },
): Promise<Outcome<SessionMcpSelectionView>> {
  return call(() =>
    api(SessionMcpSelectionView, `${s$(sessionId)}/mcp-selection/${encodeURIComponent(agentId)}`, {
      method: 'PUT',
      tenantId,
      body,
      ifMatch: version,
    }),
  );
}

export async function sessionCleanupAction(
  tenantId: string,
  sessionId: string,
): Promise<Outcome<SessionMcpCleanupReceipt>> {
  return call(() => api(SessionMcpCleanupReceipt, `${s$(sessionId)}/mcp-cleanup`, { tenantId }));
}

export async function endSessionToolsAction(
  tenantId: string,
  sessionId: string,
): Promise<Outcome<SessionMcpCleanupReceipt>> {
  return call(() =>
    api(SessionMcpCleanupReceipt, `${s$(sessionId)}/mcp-cleanup`, {
      method: 'POST',
      tenantId,
      body: {},
    }),
  );
}
