'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { AgentRun, RunMandate, RunMandatePreview } from '@aicos/contracts';
import { api } from '@/server/api';
import { confirmed, fromProblem, text, type FormState } from '@/server/forms';
import { parseUsd } from '@/app/t/[tenantId]/operations/spend';

/**
 * ADR-0201: approve a mandate for one task and start its implementing run. The first submission
 * previews the exact terms and asks; only the confirmed submission records anything.
 */
export async function startWithReviewerAction(
  tenantId: string,
  taskId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    agentId: text(fd, 'agentId'),
    reviewerAgentId: text(fd, 'reviewerAgentId'),
    budget: text(fd, 'budget'),
    share: text(fd, 'share'),
    days: text(fd, 'days'),
  };
  const budget = parseUsd(values.budget);
  const share = parseUsd(values.share);
  const days = Number(values.days);
  const fieldErrors: Record<string, string> = {};
  if (!budget) fieldErrors.budget = 'Enter the whole budget in US dollars, for example 5 or 2.50.';
  if (share === undefined || share === null)
    fieldErrors.share = 'Enter the reviewer’s share in US dollars, for example 1.';
  if (!Number.isInteger(days) || days < 1 || days > 30) fieldErrors.days = 'Choose 1 to 30 days.';
  if (values.agentId === values.reviewerAgentId)
    fieldErrors.reviewerAgentId = 'Choose a different AI employee to review.';
  if (Object.keys(fieldErrors).length || !budget || share === undefined || share === null)
    return { fieldErrors, values, nextKey: randomUUID() };
  const terms = {
    agentId: values.agentId,
    reviewerAgentId: values.reviewerAgentId,
    permittedOperations: ['implement', 'request_review'],
    budgetMicros: budget,
    reviewShareMicros: share,
    expiresAt: new Date(Date.now() + days * 86_400_000).toISOString(),
  };
  const t = `/v1/tasks/${encodeURIComponent(taskId)}`;
  if (!confirmed(fd)) {
    const p = await api(RunMandatePreview, `${t}/mandates/preview`, {
      method: 'POST',
      body: terms,
      tenantId,
      canWriteCookies: true,
    });
    if (!p.ok) return fromProblem(p.problem, values);
    return { confirm: `Approve these terms and start? ${p.data.summary.lines.join(' ')}`, values };
  }
  const m = await api(RunMandate, `${t}/mandates`, {
    method: 'POST',
    body: terms,
    tenantId,
    idempotencyKey: randomUUID(),
    canWriteCookies: true,
  });
  if (!m.ok) return fromProblem(m.problem, values);
  const run = await api(AgentRun, `${t}/runs`, {
    method: 'POST',
    body: { agentId: values.agentId, mandateId: m.data.id },
    tenantId,
    idempotencyKey: randomUUID(),
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  if (!run.ok) return fromProblem(run.problem, values);
  return {
    nextKey: randomUUID(),
    done: `Approved the terms and started ${run.data.agentName}. A read-only review starts when the change is published.`,
  };
}

/** ADR-0201: revoke a mandate; both of its runs stop at their next step. */
export async function revokeMandateAction(
  tenantId: string,
  runId: string,
  mandateId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const reason = text(fd, 'reason').trim();
  if (!reason)
    return {
      fieldErrors: { reason: 'Give a reason; it is recorded with the decision.' },
      nextKey: randomUUID(),
    };
  const r = await api(RunMandate, `/v1/mandates/${encodeURIComponent(mandateId)}/revoke`, {
    method: 'POST',
    body: { reason },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, { reason });
  revalidatePath(`/t/${tenantId}/run/${runId}`);
  return {
    nextKey: randomUUID(),
    done: 'Revoked. Its runs stop at their next step and no review starts.',
  };
}
