'use server';

import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';
import {
  FolderExplorer,
  TurnCreated,
  TurnDetail,
  TurnEventPage,
  TurnPreview,
  type FolderExplorerMatch,
  type TurnCommand,
  type TurnPinInput,
} from '@aicos/contracts';
import { api } from '@/server/api';

/**
 * Cowork 14c (ADR-0237): the BFF calls of the turn composer and turn cards. Each returns plain
 * data or a sentence for the person; the API decides every authorization again.
 */
export type Outcome<T> = { ok: true; data: T } | { ok: false; status: number; error: string };

const s$ = (sessionId: string) => `/v1/cowork-sessions/${encodeURIComponent(sessionId)}`;

function failed(status: number, code: string | undefined, detail: string | undefined) {
  if (status === 404) return 'This session or turn is no longer available to you.';
  if (status === 403) return 'Your role cannot start work. Nothing ran.';
  if (code === 'session_turn_preview_stale')
    return 'What this would do changed since you reviewed it. Nothing ran: review it again.';
  if (code === 'session_turn_pin_unavailable')
    return 'A pinned file is no longer available to this project. Nothing ran: remove it and review again.';
  if (code === 'idempotency_key_reuse')
    return 'This send was already used for something else. Nothing ran; review it again to send it as new.';
  if (status === 412)
    return 'New messages arrived since your review. Nothing ran: read them, then review again.';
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
      error: 'No answer came back. Your text is kept; try again (the same send never runs twice).',
    };
  }
}

export async function previewTurnAction(
  tenantId: string,
  sessionId: string,
  command: TurnCommand,
  pins: TurnPinInput[],
): Promise<Outcome<TurnPreview>> {
  return call(() =>
    api(TurnPreview, `${s$(sessionId)}/turns/preview`, {
      method: 'POST',
      tenantId,
      body: { command, pins },
    }),
  );
}

export async function createTurnAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  body: {
    clientSendId: string;
    expectedRevision: number;
    body: string;
    command: TurnCommand;
    pins: TurnPinInput[];
    effectDigest: string;
  },
): Promise<Outcome<TurnCreated>> {
  const r = await call<TurnCreated>(() =>
    api(TurnCreated, `${s$(sessionId)}/turns`, {
      method: 'POST',
      tenantId,
      body,
      canWriteCookies: true,
    }),
  );
  if (r.ok)
    revalidatePath(
      `/t/${tenantId}/c/${companyId}/cowork/sessions/${encodeURIComponent(sessionId)}`,
    );
  return r;
}

export async function turnDetailAction(
  tenantId: string,
  sessionId: string,
  turnId: string,
): Promise<Outcome<TurnDetail>> {
  return call(() =>
    api(TurnDetail, `${s$(sessionId)}/turns/${encodeURIComponent(turnId)}`, { tenantId }),
  );
}

export async function turnEventsAction(
  tenantId: string,
  sessionId: string,
  turnId: string,
  cursor: string | null,
): Promise<Outcome<TurnEventPage>> {
  const q = new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) });
  return call(() =>
    api(TurnEventPage, `${s$(sessionId)}/turns/${encodeURIComponent(turnId)}/events?${q}`, {
      tenantId,
    }),
  );
}

/** Files of the project's granted folders whose name contains `query` (already listed ones). */
export async function searchFilesAction(
  tenantId: string,
  projectId: string,
  query: string,
): Promise<Outcome<FolderExplorerMatch[]>> {
  const r = await call<FolderExplorer>(() =>
    api(
      FolderExplorer,
      `/v1/projects/${encodeURIComponent(projectId)}/folder-explorer?q=${encodeURIComponent(query)}`,
      { tenantId },
    ),
  );
  return r.ok ? { ok: true, data: r.data.matches.filter((m) => m.kind === 'file') } : r;
}
