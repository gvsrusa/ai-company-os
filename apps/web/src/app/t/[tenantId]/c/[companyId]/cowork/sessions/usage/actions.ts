'use server';

import { unstable_rethrow } from 'next/navigation';
import { TurnUsage } from '@aicos/contracts';
import { api } from '@/server/api';

/**
 * Cowork 08c: the BFF read behind the turn usage gauge. The API authorizes every call again
 * (session, turn, run and task), so a reconnect after access was lost gets nothing.
 */
export type UsageOutcome =
  { ok: true; data: TurnUsage } | { ok: false; status: number; error: string };

export async function turnUsageAction(
  tenantId: string,
  sessionId: string,
  turnId: string,
): Promise<UsageOutcome> {
  try {
    const r = await api(
      TurnUsage,
      `/v1/cowork-sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/usage`,
      { tenantId },
    );
    if (r.ok) return { ok: true, data: r.data };
    return {
      ok: false,
      status: r.status,
      error:
        r.status === 404 || r.status === 403
          ? 'This turn is no longer available to you.'
          : (r.problem.detail ?? 'Usage could not be read.'),
    };
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, status: 0, error: 'No answer came back.' };
  }
}
