'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { KnowledgeQuarantineView, ReflectionProposal } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

/** Quarantines one knowledge version and everything derived from it (ADR-0199). */
export async function quarantineKnowledgeAction(
  tenantId: string,
  companyId: string,
  knowledgeId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const reason = text(fd, 'reason').trim();
  if (!reason)
    return {
      fieldErrors: { reason: 'Give a reason; it is recorded with the quarantine.' },
      values: { reason },
      nextKey: randomUUID(),
    };
  const r = await api(
    KnowledgeQuarantineView,
    `/v1/knowledge/${encodeURIComponent(knowledgeId)}/quarantine`,
    { method: 'POST', body: { reason }, tenantId, ifMatch: version, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, { reason });
  revalidatePath(`/t/${tenantId}/c/${companyId}/knowledge/${knowledgeId}`);
  revalidatePath(`/t/${tenantId}/c/${companyId}/knowledge`);
  const derived = r.data.derived.length;
  return {
    nextKey: randomUUID(),
    done: `Quarantined. Agents no longer retrieve it${derived ? ` or the ${derived} ${derived === 1 ? 'version' : 'versions'} derived from it` : ''}; runs that received it stop at their next step.`,
  };
}

/** Proposes a summary of a finished run; it stays out of shared knowledge until promoted. */
export async function proposeReflectionAction(
  tenantId: string,
  runId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { title: text(fd, 'title'), body: text(fd, 'body') };
  const r = await api(
    ReflectionProposal,
    `/v1/agent-runs/${encodeURIComponent(runId)}/reflection-proposals`,
    {
      method: 'POST',
      body: { title: values.title.trim(), body: values.body.trim() },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey') || randomUUID(),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values);
  revalidatePath(`/t/${tenantId}/run/${runId}`);
  revalidatePath(`/t/${tenantId}/c/${r.data.companyId}/knowledge`);
  return {
    nextKey: randomUUID(),
    done: `Proposed, citing ${r.data.citations.length} knowledge ${r.data.citations.length === 1 ? 'version' : 'versions'}. It is not shared knowledge until someone promotes it.`,
  };
}

/** Promotes or rejects a reflection proposal (ADR-0199). */
export async function decideReflectionAction(
  tenantId: string,
  companyId: string,
  proposalId: string,
  version: number,
  decision: 'promote' | 'reject',
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const reason = text(fd, 'reason').trim();
  const r = await api(
    ReflectionProposal,
    `/v1/reflection-proposals/${encodeURIComponent(proposalId)}/decision`,
    {
      method: 'POST',
      body: { decision, ...(reason ? { reason } : {}) },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, { reason });
  revalidatePath(`/t/${tenantId}/c/${companyId}/knowledge`);
  return {
    nextKey: randomUUID(),
    done: decision === 'promote' ? 'Promoted to shared knowledge.' : 'Rejected.',
  };
}
