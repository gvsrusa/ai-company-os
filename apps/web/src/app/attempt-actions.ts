'use server';

import { z } from 'zod';
import { FileStartAttempts, RunFileStart, RunKnowledgeChanges } from '@aicos/contracts';
import { api } from '@/server/api';

/**
 * ADR-0166: reads behind "Choose an earlier attempt" in the start dialog and "Knowledge changed
 * since this run" in the review forms. All read-only; the start and the decision re-check
 * everything they depend on. A result for a run of another task (a forged or stale id) is
 * `unavailable`, never another run's answer.
 */
export type AttemptPage =
  { ok: true; page: z.infer<typeof FileStartAttempts> } | { ok: false; error: string };
export type AttemptSource =
  { ok: true; source: z.infer<typeof RunFileStart>['source'] } | { ok: false; error: string };
export type ReviewRunKnowledgeResult =
  { kind: 'changes'; changes: z.infer<typeof RunKnowledgeChanges> } | { kind: 'unavailable' };

const Id = z.uuid();
const Cursor = z
  .string()
  .regex(/^[0-9a-f.-]{1,200}$/)
  .optional();
const rethrowRedirect = (e: unknown) => {
  // A redirect to sign in (expired session) must still happen.
  if (e && typeof e === 'object' && 'digest' in e) throw e;
};

/** One page of the task's attempts, newest first. */
export async function loadAttemptsAction(
  tenantId: string,
  taskId: string,
  cursor?: string,
): Promise<AttemptPage> {
  const fail = { ok: false as const, error: 'The earlier attempts could not be loaded.' };
  if (
    ![tenantId, taskId].every((v) => Id.safeParse(v).success) ||
    !Cursor.safeParse(cursor).success
  )
    return fail;
  try {
    const r = await api(
      FileStartAttempts,
      `/v1/tasks/${encodeURIComponent(taskId)}/file-start-attempts?limit=5${
        cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
      }`,
      { tenantId, canWriteCookies: true },
    );
    if (!r.ok || r.data.taskId !== taskId) return fail;
    return { ok: true, page: r.data };
  } catch (e) {
    rethrowRedirect(e);
    return fail;
  }
}

/** The selected attempt, resolved again from its records now (what the start will pin). */
export async function loadAttemptSourceAction(
  tenantId: string,
  taskId: string,
  runId: string,
): Promise<AttemptSource> {
  const fail = { ok: false as const, error: 'This attempt could not be checked.' };
  if (![tenantId, taskId, runId].every((v) => Id.safeParse(v).success)) return fail;
  try {
    const r = await api(RunFileStart, `/v1/agent-runs/${encodeURIComponent(runId)}/file-start`, {
      tenantId,
      canWriteCookies: true,
    });
    if (!r.ok || r.data.taskId !== taskId || r.data.runId !== runId) return fail;
    return { ok: true, source: r.data.source };
  } catch (e) {
    rethrowRedirect(e);
    return fail;
  }
}

/** Corrected knowledge the selected review run received (read-only). */
export async function loadReviewRunKnowledgeAction(
  tenantId: string,
  taskId: string,
  runId: string,
): Promise<ReviewRunKnowledgeResult> {
  if (![tenantId, taskId, runId].every((v) => Id.safeParse(v).success))
    return { kind: 'unavailable' };
  try {
    const r = await api(
      RunKnowledgeChanges,
      `/v1/agent-runs/${encodeURIComponent(runId)}/knowledge-changes`,
      { tenantId, canWriteCookies: true },
    );
    if (!r.ok || r.data.taskId !== taskId || r.data.runId !== runId) return { kind: 'unavailable' };
    return { kind: 'changes', changes: r.data };
  } catch (e) {
    rethrowRedirect(e);
    return { kind: 'unavailable' };
  }
}
