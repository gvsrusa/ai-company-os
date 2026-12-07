import { AgentList, CoworkRosterPage } from '@aicos/contracts';
import { unstable_rethrow } from 'next/navigation';
import { api } from '@/server/api';
import { must } from '@/server/data';

export type RosterRead =
  | { kind: 'ok'; page: CoworkRosterPage }
  /** The cursor no longer pages this view (another filter, person or a rotated key). */
  | { kind: 'stale' }
  /**
   * The roster read failed. The employees are listed from the plain employee list when that read
   * works, each with "Status unavailable"; nothing is presented as idle.
   */
  | {
      kind: 'unavailable';
      employees: { agentId: string; name: string; roleTitle: string }[] | null;
    };

/** A failed read (network, contract) is unavailable; a sign-in redirect still happens. */
const unavailable = (e: unknown) => {
  unstable_rethrow(e);
  return null;
};

/**
 * Reads the Cowork roster through the BFF. Not found and denied go to the tenant's not-found and
 * error pages (`must`), exactly as for any other company record.
 */
export async function readRoster(
  tenantId: string,
  companyId: string,
  q: { project?: string | undefined; cursor?: string | undefined; limit?: number } = {},
): Promise<RosterRead> {
  const c = encodeURIComponent(companyId);
  const s = new URLSearchParams({ limit: String(q.limit ?? 100) });
  if (q.project) s.set('projectId', q.project);
  if (q.cursor) s.set('cursor', q.cursor);
  const r = await api(CoworkRosterPage, `/v1/companies/${c}/cowork/roster?${s}`, {
    tenantId,
  }).catch(unavailable);
  if (r?.ok) return { kind: 'ok', page: r.data };
  if (r && r.status === 400 && r.problem.code === 'invalid_cursor') return { kind: 'stale' };
  if (r && r.status < 500) must(r);
  const agents = await api(AgentList, `/v1/companies/${c}/agents`, { tenantId }).catch(unavailable);
  return {
    kind: 'unavailable',
    employees: agents?.ok
      ? agents.data.items
          .filter((a) => a.status !== 'retired')
          .map((a) => ({ agentId: a.id, name: a.name, roleTitle: a.roleTitle }))
      : null,
  };
}
