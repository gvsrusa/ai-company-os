'use server';

import { revalidatePath } from 'next/cache';
import { RepositoryCheckPolicy } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, type FormState } from '@/server/forms';

/**
 * Replaces one repository's required CI checks (ADR-0079). Each selected value is
 * `<appId>|<name>` of an observed check (empty app id: a run whose app was not reported).
 */
export async function setRequiredChecksAction(
  tenantId: string,
  applicationId: string,
  repositoryId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const requiredChecks = fd
    .getAll('checks')
    .filter((v): v is string => typeof v === 'string')
    .map((v) => {
      const at = v.indexOf('|');
      const appId = v.slice(0, at);
      return { name: v.slice(at + 1), appId: appId === '' ? null : appId };
    });
  const r = await api(
    RepositoryCheckPolicy,
    `/v1/repositories/${encodeURIComponent(repositoryId)}/required-checks`,
    {
      method: 'PUT',
      body: { requiredChecks },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  if (!r.ok) {
    if (r.problem.code === 'precondition_failed')
      return {
        error: 'Someone changed the required checks since this page loaded. Reload and try again.',
      };
    return fromProblem(r.problem, {});
  }
  const n = r.data.requiredChecks.length;
  return {
    done: n
      ? `Merges of this repository now require ${n} named check${n > 1 ? 's' : ''}.`
      : 'Merges of this repository no longer require named checks.',
  };
}
