'use server';

import { revalidatePath } from 'next/cache';
import { RepositoryMergeMode } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, type FormState } from '@/server/forms';

/**
 * Switches who completes approved merges of one repository (ADR-0082). The API revokes open
 * merge requests raised under the previous mode.
 */
export async function setMergeModeAction(
  tenantId: string,
  applicationId: string,
  repositoryId: string,
  version: number,
  mode: 'direct' | 'external',
  _p: FormState,
): Promise<FormState> {
  const r = await api(
    RepositoryMergeMode,
    `/v1/repositories/${encodeURIComponent(repositoryId)}/merge-mode`,
    { method: 'PUT', body: { mode }, tenantId, ifMatch: version, canWriteCookies: true },
  );
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  if (!r.ok) {
    if (r.problem.code === 'precondition_failed')
      return {
        error: 'Someone changed the merge mode since this page loaded. Reload and try again.',
      };
    return fromProblem(r.problem, {});
  }
  const n = r.data.invalidatedRequestIds?.length ?? 0;
  const revoked = n
    ? ` ${n} open merge request${n > 1 ? 's were' : ' was'} revoked; raise new ones.`
    : '';
  return {
    done:
      (r.data.mode === 'external'
        ? 'Approved merges of this repository are now completed on GitHub.'
        : 'Approved merges of this repository are now completed by the platform.') + revoked,
  };
}
