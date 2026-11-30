'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  AgentRun,
  BaselineCheck,
  BaselineCheckRecovery,
  RepositoryTestProfile,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { baselineStartBody } from '@/app/run-terms';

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

/**
 * ADR-0118: runs the repository's test profile on the unmodified head, on the selected AI
 * employee's execution environment. Bound to the profile version the person saw (If-Match).
 */
export async function testRepositorySetupAction(
  tenantId: string,
  projectId: string,
  taskId: string,
  agentId: string,
  profileVersion: number,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(BaselineCheck, `/v1/tasks/${encodeURIComponent(taskId)}/baseline-checks`, {
    method: 'POST',
    body: { agentId },
    tenantId,
    ifMatch: profileVersion,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/p/${projectId}`);
  if (!r.ok) {
    if (r.status === 412)
      return {
        error:
          'The repository’s test profile changed since this page was loaded. The current profile is shown now; check again to test it.',
      };
    return fromProblem(r.problem, {});
  }
  return {
    done:
      r.data.status === 'failed'
        ? (r.data.failureReason ?? 'The check could not start.')
        : `Testing ${r.data.repositoryName} at ${r.data.commitSha.slice(0, 12)}. The result appears here when the suite finishes.`,
  };
}

/**
 * ADR-0123: a check whose deadline passed without a result (its worker was lost) is failed and
 * replaced from the same panel. Bound to the exact check and the profile version the person saw.
 */
export async function recoverRepositorySetupCheckAction(
  tenantId: string,
  projectId: string,
  taskId: string,
  agentId: string,
  checkId: string,
  profileVersion: number,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(
    BaselineCheckRecovery,
    `/v1/tasks/${encodeURIComponent(taskId)}/baseline-checks/${encodeURIComponent(checkId)}/recover`,
    { method: 'POST', body: { agentId }, tenantId, ifMatch: profileVersion, canWriteCookies: true },
  );
  revalidatePath(`/t/${tenantId}/p/${projectId}`);
  if (!r.ok) {
    if (r.status === 412)
      return {
        error:
          'The repository’s test profile changed since this page was loaded. The current profile is shown now; nothing was queued.',
      };
    return fromProblem(r.problem, {});
  }
  const c = r.data.replacement;
  return {
    done:
      c.status === 'failed'
        ? `The lost check was marked failed. ${c.failureReason ?? 'The new check could not start.'}`
        : `The lost check was marked failed. Testing ${c.repositoryName} at ${c.commitSha.slice(0, 12)} again; the result appears here when the suite finishes.`,
  };
}

/**
 * ADR-0128: starts the selection's first coding run from the passing baseline check shown. Only
 * the check id is sent (ADR-0180: with the repair and publish-gate choices); the API resolves
 * and re-checks its facts (repository, profile, runner image, execution environment, outcome
 * and the provider head) and pins the tested commit.
 */
export async function startFromTestedBaselineAction(
  tenantId: string,
  projectId: string,
  taskId: string,
  agentId: string,
  checkId: string,
  repositoryId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(AgentRun, `/v1/tasks/${encodeURIComponent(taskId)}/runs`, {
    method: 'POST',
    // ADR-0180: the repair and publish-gate choices (ADR-0185: and "repository change required")
    // beside the tested commit, in the same idempotent start request.
    body: baselineStartBody(fd, { agentId, repositoryId, checkId }),
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) {
    revalidatePath(`/t/${tenantId}/p/${projectId}`);
    return fromProblem(r.problem, {
      testRepair: text(fd, 'testRepair'),
      publishOnlyIfGreen: text(fd, 'publishOnlyIfGreen'),
      repositoryChangeRequired: text(fd, 'repositoryChangeRequired'),
    });
  }
  redirect(`/t/${tenantId}/run/${r.data.id}`);
}
