'use server';

import { revalidatePath } from 'next/cache';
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
