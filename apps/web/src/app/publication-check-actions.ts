'use server';

import { revalidatePath } from 'next/cache';
import { RunPublicationCheck, TaskPublicationEvidence } from '@aicos/contracts';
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

/**
 * ADR-0170: attaches the verified pull request of check `checkId` to the run's task as dated
 * evidence. The API compares GitHub again against the pull request and head shown; nothing is
 * recorded unless they still match. A repeat returns the record already attached.
 */
export async function attachPublicationEvidenceAction(
  tenantId: string,
  runId: string,
  checkId: string,
  pullRequestNumber: number,
  headSha: string,
  _p: FormState,
): Promise<FormState> {
  const r = await api(
    TaskPublicationEvidence,
    `/v1/agent-runs/${encodeURIComponent(runId)}/publication-checks/${encodeURIComponent(checkId)}/task-evidence`,
    { method: 'POST', body: { pullRequestNumber, headSha }, tenantId, canWriteCookies: true },
  );
  revalidatePath(`/t/${tenantId}/run/${runId}`);
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}/task/${r.data.taskId}`);
  return {
    done: `Attached pull request #${r.data.pullRequest.number} to the task as evidence observed ${new Date(r.data.observedAt).toUTCString()}.`,
  };
}
