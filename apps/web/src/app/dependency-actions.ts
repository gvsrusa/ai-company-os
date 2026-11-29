'use server';

import { TaskDependencyCandidatePage } from '@aicos/contracts';
import type { z } from 'zod';
import { api } from '@/server/api';

export type DependencyCandidatePage = z.infer<typeof TaskDependencyCandidatePage>;

/**
 * One page of tasks `taskId` may wait for, searched by the API across every project of the
 * task's company (ADR-0100). Read on demand by the dependency picker; nothing is cached.
 */
export async function dependencyCandidates(
  tenantId: string,
  taskId: string,
  q: string,
  cursor: string | null,
): Promise<{ ok: true; page: DependencyCandidatePage } | { ok: false; message: string }> {
  const params = new URLSearchParams({ limit: '20' });
  if (q.trim()) params.set('q', q.trim().slice(0, 200));
  if (cursor) params.set('cursor', cursor);
  const r = await api(
    TaskDependencyCandidatePage,
    `/v1/tasks/${encodeURIComponent(taskId)}/dependency-candidates?${params}`,
    { tenantId, canWriteCookies: true },
  );
  return r.ok ? { ok: true, page: r.data } : { ok: false, message: r.problem.detail };
}
