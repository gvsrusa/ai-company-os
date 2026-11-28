'use server';

import { RequirementLinkCandidatePage } from '@aicos/contracts';
import type { z } from 'zod';
import { api } from '@/server/api';

export type LinkCandidateType =
  'task' | 'design_brief' | 'pull_request' | 'evidence' | 'interface_version';
export type LinkCandidatePage = z.infer<typeof RequirementLinkCandidatePage>;

/**
 * One page of records the requirement can be linked to, searched by the API in the
 * requirement's project. Read on demand by the searchable picker; nothing is cached.
 */
export async function requirementLinkCandidates(
  tenantId: string,
  requirementId: string,
  type: LinkCandidateType,
  q: string,
  cursor: string | null,
): Promise<{ ok: true; page: LinkCandidatePage } | { ok: false; message: string }> {
  const params = new URLSearchParams({ type, limit: '20' });
  if (q.trim()) params.set('q', q.trim().slice(0, 200));
  if (cursor) params.set('cursor', cursor);
  const r = await api(
    RequirementLinkCandidatePage,
    `/v1/requirements/${encodeURIComponent(requirementId)}/link-candidates?${params}`,
    { tenantId, canWriteCookies: true },
  );
  return r.ok ? { ok: true, page: r.data } : { ok: false, message: r.problem.detail };
}
