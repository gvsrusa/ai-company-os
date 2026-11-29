'use server';

import { PlanDraftPreview } from '@aicos/contracts';
import type { z } from 'zod';
import { api } from '@/server/api';

export type PlannerPreview = z.infer<typeof PlanDraftPreview>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * ADR-0148: whether the selected planner can draft a plan for the selected project now.
 * Read-only: the API creates nothing. A failed read is reported as a failure, never as "ready";
 * the create checks everything again.
 */
export async function plannerPreview(
  tenantId: string,
  objectiveId: string,
  projectId: string,
  agentId: string,
): Promise<{ ok: true; preview: PlannerPreview } | { ok: false; message: string }> {
  if (![objectiveId, projectId, agentId].every((x) => UUID.test(x)))
    return { ok: false, message: 'Choose a project and an AI employee.' };
  const params = new URLSearchParams({ projectId, agentId });
  const r = await api(
    PlanDraftPreview,
    `/v1/objectives/${encodeURIComponent(objectiveId)}/plan-draft-preview?${params}`,
    { tenantId, canWriteCookies: true },
  );
  return r.ok ? { ok: true, preview: r.data } : { ok: false, message: r.problem.detail };
}
