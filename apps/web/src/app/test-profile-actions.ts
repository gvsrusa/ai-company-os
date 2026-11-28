'use server';

import { revalidatePath } from 'next/cache';
import { RepositoryTestProfile } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

/** Chooses the test runner a repository's pull requests are verified with (ADR-0074). */
export async function setTestProfileAction(
  tenantId: string,
  applicationId: string,
  repositoryId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { runner: text(fd, 'runner'), timeoutSeconds: text(fd, 'timeoutSeconds') };
  const r = await api(
    RepositoryTestProfile,
    `/v1/repositories/${encodeURIComponent(repositoryId)}/test-profile`,
    {
      method: 'PUT',
      body: { runner: values.runner, timeoutSeconds: Number(values.timeoutSeconds) },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  if (!r.ok) return fromProblem(r.problem, values);
  const chosen = r.data.runners.find((x) => x.runner === r.data.runner);
  return {
    done: `New runs verify pull requests with ${chosen?.label ?? r.data.runner} (${r.data.command}). Runs already queued keep the profile they started with.`,
  };
}
