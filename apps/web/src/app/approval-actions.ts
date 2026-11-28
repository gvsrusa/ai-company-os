'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { ApprovalRequest } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

/** Asks for a pull request merge to be approved, pinned to the head shown on the page. */
export async function requestMergeAction(
  tenantId: string,
  companyId: string,
  pullRequestId: string,
  headSha: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    ApprovalRequest,
    `/v1/companies/${encodeURIComponent(companyId)}/approval-requests`,
    {
      method: 'POST',
      body: {
        action: 'pull_request.merge',
        target: { pullRequestId, headSha },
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

/** Approves or rejects; the API re-checks role, separation of duties, expiry and policy. */
export async function decideApprovalAction(
  tenantId: string,
  requestId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    ApprovalRequest,
    `/v1/approval-requests/${encodeURIComponent(requestId)}/decisions`,
    {
      method: 'POST',
      body: { decision: text(fd, 'decision'), reason: text(fd, 'reason') },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/approvals/${requestId}`);
  if (!r.ok)
    return fromProblem(r.problem, { decision: text(fd, 'decision'), reason: text(fd, 'reason') });
  return { done: `Recorded. The request is now ${r.data.status}.` };
}

/** Executes an approved request: the API re-reads the live target first and runs it once. */
export async function executeApprovalAction(
  tenantId: string,
  companyId: string,
  requestId: string,
  version: number,
  _p: FormState,
): Promise<FormState> {
  const r = await api(
    ApprovalRequest,
    `/v1/approval-requests/${encodeURIComponent(requestId)}/execute`,
    { method: 'POST', body: {}, tenantId, ifMatch: version, canWriteCookies: true },
  );
  revalidatePath(`/t/${tenantId}/approvals/${requestId}`);
  if (!r.ok) {
    const state = fromProblem(r.problem, {});
    // The API reports a missing connection as a plain conflict (no dedicated code), and leaves
    // the request approved: connect GitHub, then execute again.
    if (r.problem.code === 'integration_not_connected')
      state.fix = {
        href: `/t/${tenantId}/c/${companyId}/integrations`,
        label: 'Connect GitHub for this company',
      };
    return state;
  }
  return { done: 'Executed.' };
}

/**
 * Withdraws an open request before it executes (ADR-0075). The API serializes this with
 * execution: if the action already ran (or failed), it says so and nothing is revoked.
 */
export async function revokeApprovalAction(
  tenantId: string,
  requestId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    ApprovalRequest,
    `/v1/approval-requests/${encodeURIComponent(requestId)}/revoke`,
    {
      method: 'POST',
      body: { reason: text(fd, 'reason') },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/approvals/${requestId}`);
  if (!r.ok) return fromProblem(r.problem, { reason: text(fd, 'reason') });
  return { done: 'Revoked. This request can no longer be executed.' };
}
