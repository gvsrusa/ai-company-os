'use server';

import { PlanLaunchPreview } from '@aicos/contracts';
import type { z } from 'zod';
import { api } from '@/server/api';

export type LaunchRowPreview = z.infer<typeof PlanLaunchPreview>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * ADR-0139: one launch row previewed for the employee and repository selected in it. Read-only:
 * the API attaches nothing. A failed read is reported as a failure, never as "ready".
 */
export async function launchRowPreview(
  tenantId: string,
  draftId: string,
  taskId: string,
  agentId: string,
  repositoryId: string | null,
): Promise<{ ok: true; preview: LaunchRowPreview } | { ok: false; message: string }> {
  if (![draftId, taskId, agentId].every((x) => UUID.test(x)))
    return { ok: false, message: 'Choose an employee for this task.' };
  const params = new URLSearchParams({ taskId, agentId });
  if (repositoryId && UUID.test(repositoryId)) params.set('repositoryId', repositoryId);
  const r = await api(
    PlanLaunchPreview,
    `/v1/plan-drafts/${encodeURIComponent(draftId)}/launch-preview?${params}`,
    { tenantId, canWriteCookies: true },
  );
  return r.ok ? { ok: true, preview: r.data } : { ok: false, message: r.problem.detail };
}
