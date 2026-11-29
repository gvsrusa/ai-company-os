'use server';

import { ProjectRequirementSearchPage } from '@aicos/contracts';
import { api } from '@/server/api';

export type PlanRequirementPage = ProjectRequirementSearchPage;

/**
 * ADR-0108: one page of a project's agreed requirements, by key or statement, for the plan form.
 * The API applies the project and status before ranking and paging and binds both to the cursor;
 * nothing is cached, and a failed read is reported as a failure, never as an empty list.
 */
export async function planRequirementCandidates(
  tenantId: string,
  projectId: string,
  q: string,
  cursor: string | null,
): Promise<{ ok: true; page: PlanRequirementPage } | { ok: false; message: string }> {
  const params = new URLSearchParams({ status: 'agreed', limit: '20' });
  if (q.trim()) params.set('q', q.trim().slice(0, 200));
  if (cursor) params.set('cursor', cursor);
  const r = await api(
    ProjectRequirementSearchPage,
    `/v1/projects/${encodeURIComponent(projectId)}/requirement-search?${params}`,
    { tenantId, canWriteCookies: true },
  );
  return r.ok ? { ok: true, page: r.data } : { ok: false, message: r.problem.detail };
}
