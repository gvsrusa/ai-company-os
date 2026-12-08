'use server';

import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';
import { z } from 'zod';
import {
  DraftQueue,
  QueuedDraftResult,
  type DraftQueueCreate,
  type DraftQueueSubmit,
  type DraftQueueUpdate,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { failure } from './model';

/**
 * Cowork 14d (ADR-0242): the BFF calls of the personal draft queue. Each returns plain data or a
 * sentence for the person; the API decides every authorization again and never shows anyone
 * else's drafts.
 */
export type Outcome<T> = { ok: true; data: T } | { ok: false; status: number; error: string };

const q$ = (sessionId: string) =>
  `/v1/cowork-sessions/${encodeURIComponent(sessionId)}/draft-queue`;
const page = (tenantId: string, companyId: string, sessionId: string) =>
  `/t/${tenantId}/c/${companyId}/cowork/sessions/${encodeURIComponent(sessionId)}`;

async function call<T>(
  run: () => Promise<Awaited<ReturnType<typeof api>>>,
  done?: () => void,
): Promise<Outcome<T>> {
  try {
    const r = await run();
    if (r.ok) {
      done?.();
      return { ok: true, data: r.data as T };
    }
    return {
      ok: false,
      status: r.status,
      error: failure(r.status, r.problem.code, r.problem.detail),
    };
  } catch (e) {
    unstable_rethrow(e);
    return {
      ok: false,
      status: 0,
      error: 'No answer came back. Your text is kept; try again (the same send never goes twice).',
    };
  }
}

export async function readQueueAction(
  tenantId: string,
  sessionId: string,
): Promise<Outcome<DraftQueue>> {
  return call(() => api(DraftQueue, q$(sessionId), { tenantId }));
}

export async function addDraftAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  body: DraftQueueCreate,
): Promise<Outcome<QueuedDraftResult>> {
  return call(
    () =>
      api(QueuedDraftResult, q$(sessionId), {
        method: 'POST',
        tenantId,
        body,
        canWriteCookies: true,
      }),
    () => revalidatePath(page(tenantId, companyId, sessionId)),
  );
}

export async function editDraftAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  draftId: string,
  revision: number,
  body: DraftQueueUpdate,
): Promise<Outcome<QueuedDraftResult>> {
  return call(
    () =>
      api(QueuedDraftResult, `${q$(sessionId)}/${encodeURIComponent(draftId)}`, {
        method: 'PATCH',
        tenantId,
        body,
        ifMatch: revision,
        canWriteCookies: true,
      }),
    () => revalidatePath(page(tenantId, companyId, sessionId)),
  );
}

export async function removeDraftAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  draftId: string,
  revision: number,
): Promise<Outcome<null>> {
  return call(
    () =>
      api(z.null(), `${q$(sessionId)}/${encodeURIComponent(draftId)}`, {
        method: 'DELETE',
        tenantId,
        ifMatch: revision,
        canWriteCookies: true,
      }),
    () => revalidatePath(page(tenantId, companyId, sessionId)),
  );
}

export async function reorderAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  expectedRevision: number,
  order: string[],
): Promise<Outcome<DraftQueue>> {
  return call(
    () =>
      api(DraftQueue, `${q$(sessionId)}/order`, {
        method: 'PUT',
        tenantId,
        body: { expectedRevision, order },
        canWriteCookies: true,
      }),
    () => revalidatePath(page(tenantId, companyId, sessionId)),
  );
}

export async function clearQueueAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  revision: number,
): Promise<Outcome<DraftQueue>> {
  return call(
    () =>
      api(DraftQueue, q$(sessionId), {
        method: 'DELETE',
        tenantId,
        ifMatch: revision,
        canWriteCookies: true,
      }),
    () => revalidatePath(page(tenantId, companyId, sessionId)),
  );
}

export async function submitDraftAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  draftId: string,
  body: DraftQueueSubmit,
): Promise<Outcome<QueuedDraftResult>> {
  return call(
    () =>
      api(QueuedDraftResult, `${q$(sessionId)}/${encodeURIComponent(draftId)}/submit`, {
        method: 'POST',
        tenantId,
        body,
        canWriteCookies: true,
      }),
    () => revalidatePath(page(tenantId, companyId, sessionId)),
  );
}
