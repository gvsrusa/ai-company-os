'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { taskHref } from '@/components/setup-actions';
import type { FormState } from '@/server/forms';
import { transitionTaskAction } from './work-actions';

/**
 * ADR-0133: "Move task to Ready" beside a failed first coding run. The same task transition the
 * task page makes (failed → ready, held to the version the checklist read, so a stale tab is
 * refused), then the project page is refreshed so the checklist shows the next action.
 */
export async function retryFromSetupAction(
  tenantId: string,
  projectId: string,
  taskId: string,
  version: number,
  p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await transitionTaskAction(tenantId, taskId, version, p, fd);
  revalidatePath(`/t/${tenantId}/p/${projectId}`);
  return r;
}

/**
 * ADR-0175: "Continue from this attempt" beside a failed first coding run. The same failed → ready
 * transition (held to the version the checklist read); only when it succeeds does the founder go
 * on to the task's run preview opened on that attempt's files (its run, terminal event and
 * manifest digest, as the checklist read them), where they confirm the start. A refused move
 * stays here with its explanation; nothing is started from the checklist.
 */
export async function continueFromSetupAction(
  tenantId: string,
  projectId: string,
  target: {
    taskId: string;
    version: number;
    agentId: string;
    repositoryId: string | null;
    startFrom: { runId: string; terminalSeq: number; manifestDigest: string };
  },
  p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await transitionTaskAction(tenantId, target.taskId, target.version, p, fd);
  revalidatePath(`/t/${tenantId}/p/${projectId}`);
  if (r.error || r.fieldErrors || r.current || r.conflict) return r;
  redirect(
    taskHref(`/t/${tenantId}`, {
      type: 'task',
      id: target.taskId,
      agentId: target.agentId,
      ...(target.repositoryId ? { repositoryId: target.repositoryId } : {}),
      startFrom: target.startFrom,
    }),
  );
}
