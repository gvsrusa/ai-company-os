'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { ApprovalRequest, Deployment } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

/**
 * Promotes a requested deployment. The API decides whether the environment is gated: a gated
 * promotion runs only through an approved deployment.promote request (409 otherwise).
 */
export async function promoteDeploymentAction(
  tenantId: string,
  applicationId: string,
  deploymentId: string,
  version: number,
  _p: FormState,
): Promise<FormState> {
  const r = await api(Deployment, `/v1/deployments/${encodeURIComponent(deploymentId)}/promote`, {
    method: 'POST',
    body: {},
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  if (!r.ok && r.problem.code === 'conflict' && /needs an approved/.test(r.problem.detail ?? ''))
    return { error: 'This environment needs an approved request first. Use Request approval.' };
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: `Promoted. The deployment is ${r.data.status.replace('_', ' ')}.` };
}

/** Asks for a gated promotion to be approved; the request binds revision and artifact digest. */
export async function requestPromotionAction(
  tenantId: string,
  companyId: string,
  deploymentId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    ApprovalRequest,
    `/v1/companies/${encodeURIComponent(companyId)}/approval-requests`,
    {
      method: 'POST',
      body: {
        action: 'deployment.promote',
        target: { deploymentId },
        reason: text(fd, 'reason'),
      },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, { reason: text(fd, 'reason') });
  redirect(`/t/${tenantId}/approvals/${r.data.id}`);
}

/** Records the outcome the deploying pipeline reported for an in-progress deployment. */
export async function reportDeploymentAction(
  tenantId: string,
  applicationId: string,
  deploymentId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const detail = text(fd, 'detail').trim();
  const r = await api(Deployment, `/v1/deployments/${encodeURIComponent(deploymentId)}/report`, {
    method: 'POST',
    body: { outcome: text(fd, 'outcome'), ...(detail ? { detail } : {}) },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  if (!r.ok) return fromProblem(r.problem, { outcome: text(fd, 'outcome'), detail });
  return { done: `Recorded: ${r.data.status}.` };
}

/** Ends a stuck promotion as failed, locally (owners and admins); the reason is audited. */
export async function abandonDeploymentAction(
  tenantId: string,
  applicationId: string,
  deploymentId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const reason = text(fd, 'reason').trim();
  const r = await api(Deployment, `/v1/deployments/${encodeURIComponent(deploymentId)}/abandon`, {
    method: 'POST',
    body: { reason },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  if (!r.ok) return fromProblem(r.problem, { reason });
  return { done: 'Abandoned. The environment is free for the next promotion.' };
}
