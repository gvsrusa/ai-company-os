'use server';

import { revalidatePath } from 'next/cache';
import { PullRequestImpactCheck } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, type FormState } from '@/server/forms';

const OUTCOME: Record<string, string> = {
  compatible: 'compatible with the published contracts',
  potentially_breaking: 'potentially breaking',
  breaking: 'breaking for registered consumers',
  unknown: 'unknown for at least one interface',
};

/** Runs an impact check of a pull request at the head the page showed (ADR-0060). */
export async function runImpactCheckAction(
  tenantId: string,
  taskId: string,
  pullRequestId: string,
  expectedHeadSha: string,
  _p: FormState,
): Promise<FormState> {
  const r = await api(
    PullRequestImpactCheck,
    `/v1/pull-requests/${encodeURIComponent(pullRequestId)}/impact-checks`,
    { method: 'POST', body: { expectedHeadSha }, tenantId, canWriteCookies: true },
  );
  if (!r.ok) {
    if (r.problem.code === 'precondition_failed') {
      revalidatePath(`/t/${tenantId}/task/${taskId}`);
      return {
        error:
          'The pull request has a newer head than this page showed. The page now shows it; run the check again.',
      };
    }
    return fromProblem(r.problem, {});
  }
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  return {
    done:
      r.data.compatibility === null
        ? 'Checked: no interface of this application has a source in this repository.'
        : `Checked at ${r.data.headSha.slice(0, 12)}: ${OUTCOME[r.data.compatibility]}.`,
  };
}
