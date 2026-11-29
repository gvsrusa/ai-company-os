'use server';

import { revalidatePath } from 'next/cache';
import { RunPublicationCheck } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, type FormState } from '@/server/forms';

/**
 * ADR-0167: reads the run's branch and pull request on GitHub and records the dated observation.
 * The check is read-only: it never publishes, never records a pull request and never changes
 * the run.
 */
export async function checkPublicationAction(
  tenantId: string,
  runId: string,
  _p: FormState,
): Promise<FormState> {
  const r = await api(
    RunPublicationCheck,
    `/v1/agent-runs/${encodeURIComponent(runId)}/publication-checks`,
    { method: 'POST', body: {}, tenantId, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}/run/${runId}`);
  return {
    done:
      r.data.outcome === 'verified'
        ? 'Checked: GitHub holds the pull request with exactly this run’s code.'
        : 'Checked. The observation is listed below.',
  };
}
