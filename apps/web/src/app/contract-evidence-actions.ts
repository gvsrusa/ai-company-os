'use server';

import { revalidatePath } from 'next/cache';
import {
  ContractEvidenceException,
  PullRequestImpactCheck,
  RepositoryMergePolicy,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

/** Turns "require contract evidence for merge" on or off for one repository (ADR-0063). */
export async function setMergePolicyAction(
  tenantId: string,
  applicationId: string,
  repositoryId: string,
  version: number,
  requireContractEvidence: boolean,
  _p: FormState,
): Promise<FormState> {
  const r = await api(
    RepositoryMergePolicy,
    `/v1/repositories/${encodeURIComponent(repositoryId)}/merge-policy`,
    {
      method: 'PUT',
      body: { requireContractEvidence },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  if (!r.ok) return fromProblem(r.problem, {});
  return {
    done: r.data.requireContractEvidence
      ? 'Merges of this repository now need fresh contract evidence.'
      : 'Merges of this repository no longer need contract evidence.',
  };
}

/** Records an exception for one exact non-clean impact check (owners and admins). */
export async function recordContractExceptionAction(
  tenantId: string,
  path: string,
  pullRequestId: string,
  checkId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const reason = text(fd, 'reason');
  const r = await api(
    ContractEvidenceException,
    `/v1/pull-requests/${encodeURIComponent(pullRequestId)}/impact-checks/${encodeURIComponent(checkId)}/exception`,
    { method: 'POST', body: { reason }, tenantId, canWriteCookies: true },
  );
  revalidatePath(path);
  if (!r.ok) return fromProblem(r.problem, { reason });
  return { done: 'Exception recorded for this check.' };
}

/** Runs an impact check at the head the page showed, then refreshes `path`. */
export async function runEvidenceCheckAction(
  tenantId: string,
  path: string,
  pullRequestId: string,
  expectedHeadSha: string,
  _p: FormState,
): Promise<FormState> {
  const r = await api(
    PullRequestImpactCheck,
    `/v1/pull-requests/${encodeURIComponent(pullRequestId)}/impact-checks`,
    { method: 'POST', body: { expectedHeadSha }, tenantId, canWriteCookies: true },
  );
  revalidatePath(path);
  if (!r.ok) {
    if (r.problem.code === 'precondition_failed')
      return {
        error:
          'The pull request has a newer head than this page showed. Refresh the pull request on its task, then run the check again.',
      };
    return fromProblem(r.problem, {});
  }
  return { done: `Checked at ${r.data.headSha.slice(0, 12)}.` };
}
