'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import {
  ApprovalRequest,
  CapabilityRequest,
  MigrationPlan,
  ReuseProposal,
  VersionDeprecation,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

/** Capability portfolio actions (CAP-012..015, LIF-008). The API decides who may do what. */
const values = (fd: FormData) => {
  const v: Record<string, string> = {};
  for (const [k, val] of fd.entries())
    if (typeof val === 'string' && !k.startsWith('$') && k !== 'idempotencyKey') v[k] = val;
  return v;
};
const optional = (s: string) => (s.trim() ? s.trim() : null);

// ------------------------------------------------------------------ requests
export async function consolidateCapabilityAction(
  tenantId: string,
  id: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    CapabilityRequest,
    `/v1/capability-requests/${encodeURIComponent(id)}/consolidate`,
    {
      method: 'POST',
      body: { intoRequestId: text(fd, 'intoRequestId'), reason: text(fd, 'reason') },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/cr/${id}`);
  return {
    done: 'Consolidated. This request now shares the primary request’s provider task and delivery.',
  };
}

export async function scheduleCapabilityAction(
  tenantId: string,
  id: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    CapabilityRequest,
    `/v1/capability-requests/${encodeURIComponent(id)}/schedule`,
    {
      method: 'POST',
      body: {
        providerPriority: Number(text(fd, 'providerPriority')),
        scheduledFor: optional(text(fd, 'scheduledFor')),
        capacityNote: optional(text(fd, 'capacityNote')),
        reason: text(fd, 'reason'),
      },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/cr/${id}`);
  return { done: `Scheduled with provider priority ${r.data.providerPriority}.` };
}

export async function proposeReuseAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    ReuseProposal,
    `/v1/companies/${encodeURIComponent(companyId)}/reuse-proposals`,
    {
      method: 'POST',
      body: {
        requestIds: fd.getAll('requestIds').filter((v): v is string => typeof v === 'string'),
        rationale: text(fd, 'rationale'),
        proposedOwnerProjectId: text(fd, 'proposedOwnerProjectId'),
      },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  if (r.data.approvalRequestId) redirect(`/t/${tenantId}/approvals/${r.data.approvalRequestId}`);
  revalidatePath(`/t/${tenantId}/c/${companyId}/requests`);
  return { done: 'Reuse proposed.' };
}

// ------------------------------------------------------------------ version lifecycle
export async function deprecateVersionAction(
  tenantId: string,
  interfaceId: string,
  versionId: string,
  lifecycleVersion: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const replacement = optional(text(fd, 'replacementVersionId'));
  const r = await api(
    VersionDeprecation,
    `/v1/interface-versions/${encodeURIComponent(versionId)}/deprecate`,
    {
      method: 'POST',
      body: {
        sunsetDate: text(fd, 'sunsetDate').trim(),
        ...(replacement ? { replacementVersionId: replacement } : {}),
        reason: text(fd, 'reason'),
      },
      tenantId,
      ifMatch: lifecycleVersion,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/i/${interfaceId}`);
  return {
    done: `Deprecated. ${r.data.migrations.length} consumer migration(s) and migration task(s) created.`,
  };
}

export async function retireVersionAction(
  tenantId: string,
  interfaceId: string,
  versionId: string,
  lifecycleVersion: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    VersionDeprecation,
    `/v1/interface-versions/${encodeURIComponent(versionId)}/retire`,
    {
      method: 'POST',
      body: { reason: text(fd, 'reason') },
      tenantId,
      ifMatch: lifecycleVersion,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/i/${interfaceId}`);
  return { done: 'Retired. It takes no new consumers or grants.' };
}

export async function migrationStatusAction(
  tenantId: string,
  interfaceId: string,
  migrationId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    VersionDeprecation,
    `/v1/consumer-migrations/${encodeURIComponent(migrationId)}/status`,
    {
      method: 'POST',
      body: { status: text(fd, 'status'), reason: text(fd, 'reason') },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/i/${interfaceId}`);
  return { done: 'Migration status recorded.' };
}

export async function requestRetireExceptionAction(
  tenantId: string,
  companyId: string,
  versionId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    ApprovalRequest,
    `/v1/companies/${encodeURIComponent(companyId)}/approval-requests`,
    {
      method: 'POST',
      body: {
        action: 'contract.retire_exception',
        target: { interfaceVersionId: versionId },
        reason: text(fd, 'reason'),
      },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  redirect(`/t/${tenantId}/approvals/${r.data.id}`);
}

// ------------------------------------------------------------------ migration plans
export async function approvePlanAction(
  tenantId: string,
  proposalId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    MigrationPlan,
    `/v1/change-proposals/${encodeURIComponent(proposalId)}/approve-plan`,
    {
      method: 'POST',
      body: { reason: text(fd, 'reason') },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/cp/${proposalId}`);
  const ready = r.data.items.filter((i) => i.migrationTask?.state === 'ready').length;
  return { done: `Plan approved. ${ready} migration task(s) are ready.` };
}
