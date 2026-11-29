'use server';

import { randomUUID } from 'node:crypto';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import {
  AccessGrant,
  CapabilityQuestion,
  CapabilityRequest,
  ChangeProposal,
  ChangeSimulation,
  ServiceCredentialIssued,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

const values = (fd: FormData) => {
  const v: Record<string, string> = {};
  for (const [k, val] of fd.entries())
    if (typeof val === 'string' && !k.startsWith('$') && k !== 'idempotencyKey') v[k] = val;
  return v;
};
const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
const all = (fd: FormData, k: string) =>
  fd.getAll(k).filter((v): v is string => typeof v === 'string' && v !== '');

// ------------------------------------------------------------------ capability requests
export async function createCapabilityAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    requesterProjectId: text(fd, 'requesterProjectId'),
    consumerApplicationId: text(fd, 'consumerApplicationId'),
    providerApplicationId: text(fd, 'providerApplicationId'),
    title: text(fd, 'title'),
    requestedOutcome: text(fd, 'requestedOutcome'),
    acceptanceCriteria: lines(text(fd, 'acceptanceCriteria')),
    gapEvidence: text(fd, 'gapEvidence'),
    targetEnvironment: text(fd, 'targetEnvironment'),
    dataClassification: text(fd, 'dataClassification'),
    blockedTaskIds: lines(text(fd, 'blockedTaskIds')),
  };
  const r = await api(
    CapabilityRequest,
    `/v1/companies/${encodeURIComponent(companyId)}/capability-requests`,
    {
      method: 'POST',
      body,
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  redirect(`/t/${tenantId}/cr/${r.data.id}`);
}

const refresh = (tenantId: string, id: string) => revalidatePath(`/t/${tenantId}/cr/${id}`);

export async function capabilityStepAction(
  tenantId: string,
  id: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    action: text(fd, 'action'),
    reason: text(fd, 'reason'),
    ...(text(fd, 'alternativeVersionId')
      ? { alternativeVersionId: text(fd, 'alternativeVersionId') }
      : {}),
  };
  const r = await api(
    CapabilityRequest,
    `/v1/capability-requests/${encodeURIComponent(id)}/actions`,
    { method: 'POST', body, tenantId, ifMatch: version, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  refresh(tenantId, id);
  return { done: `Recorded. The request is now ${r.data.state.replace(/_/g, ' ')}.` };
}

/** ADR-0125: hand the open provider question to a teammate (bound to the question and version). */
export async function assignQuestionAction(
  tenantId: string,
  id: string,
  version: number,
  decisionId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    CapabilityQuestion,
    `/v1/capability-requests/${encodeURIComponent(id)}/question/assignment`,
    {
      method: 'POST',
      body: { decisionId, assigneeId: text(fd, 'assigneeId'), reason: text(fd, 'reason') },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  refresh(tenantId, id);
  return { done: `Handed to ${r.data.assignee.displayName}. Only they can answer it now.` };
}

export async function deliverCapabilityAction(
  tenantId: string,
  id: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    interfaceVersionId: text(fd, 'interfaceVersionId'),
    providerEvidenceIds: lines(text(fd, 'providerEvidenceIds')),
    reason: text(fd, 'reason'),
  };
  const r = await api(
    CapabilityRequest,
    `/v1/capability-requests/${encodeURIComponent(id)}/delivery`,
    { method: 'POST', body, tenantId, ifMatch: version, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  refresh(tenantId, id);
  return {
    done: 'Delivery recorded. The consumer team’s blocked work is released for integration.',
  };
}

export async function verifyCapabilityAction(
  tenantId: string,
  id: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    result: text(fd, 'result'),
    reason: text(fd, 'reason'),
    evidence: { origin: text(fd, 'origin'), artifactUri: text(fd, 'artifactUri').trim() || null },
  };
  const r = await api(
    CapabilityRequest,
    `/v1/capability-requests/${encodeURIComponent(id)}/verification`,
    { method: 'POST', body, tenantId, ifMatch: version, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  refresh(tenantId, id);
  return {
    done:
      r.data.state === 'verified_closed'
        ? 'Verified and closed.'
        : 'Failure recorded. The request stays open for the provider.',
  };
}

export async function escalateCapabilityAction(
  tenantId: string,
  id: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    CapabilityRequest,
    `/v1/capability-requests/${encodeURIComponent(id)}/escalation`,
    { method: 'POST', body: { reason: text(fd, 'reason') }, tenantId, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  refresh(tenantId, id);
  return { done: 'Escalated. Nothing changes automatically; the escalation is on the record.' };
}

// ------------------------------------------------------------------ change proposals
export async function proposeChangeAction(
  tenantId: string,
  interfaceId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  let contract: unknown;
  try {
    contract = JSON.parse(text(fd, 'contract'));
  } catch {
    return {
      error: 'The contract is not valid JSON.',
      fieldErrors: { contract: 'not valid JSON' },
      values: values(fd),
    };
  }
  const r = await api(
    ChangeProposal,
    `/v1/interfaces/${encodeURIComponent(interfaceId)}/change-proposals`,
    {
      method: 'POST',
      body: { semanticVersion: text(fd, 'semanticVersion').trim(), contract },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/i/${interfaceId}`);
  return {
    nextKey: randomUUID(),
    done: `Assessed as ${(r.data.worstAcrossVersions ?? r.data.compatibility).replace(/_/g, ' ')} across ${r.data.versionComparisons?.length ?? 1} version(s) with ${r.data.knownConsumers.length} known consumer(s). Proposal id ${r.data.id}.`,
  };
}

/** Impact of a candidate contract without recording anything (LIF-011). */
export async function simulateChangeAction(
  tenantId: string,
  interfaceId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  let contract: unknown;
  try {
    contract = JSON.parse(text(fd, 'contract'));
  } catch {
    return {
      error: 'The contract is not valid JSON.',
      fieldErrors: { contract: 'not valid JSON' },
      values: values(fd),
    };
  }
  const r = await api(
    ChangeSimulation,
    `/v1/interfaces/${encodeURIComponent(interfaceId)}/change-simulations`,
    { method: 'POST', body: { contract }, tenantId, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  const s = r.data;
  const older = s.versionComparisons.filter((v) => !v.latest).length;
  const perEnv = s.consumersByEnvironment
    .map((e) => `${e.environment}: ${e.consumerApplicationIds.length}`)
    .join(', ');
  return {
    values: values(fd),
    done: [
      `Simulation only, nothing was recorded. ${s.compatibility.replace(/_/g, ' ')} versus ${s.baselineSemanticVersion} (${s.findings.filter((f) => f.severity !== 'info').length} finding(s), ${s.rulesVersion}).`,
      older > 0
        ? `Across the latest and ${older} pinned older version(s): ${s.worstAcrossVersions.replace(/_/g, ' ')}.`
        : 'No consumer pins an older version.',
      `${s.knownConsumers.length} known consumer(s)${perEnv ? ` (${perEnv})` : ''}, ${s.indirectConsumers.length} indirect, ${s.affectedGrants.length} affected grant(s), ${s.affectedCapabilityRequests.length} affected capability request(s).`,
      s.requiresApprovedProposal
        ? 'Publishing it needs an approved change proposal.'
        : 'Publishing it does not need a change proposal.',
      s.coverageNote,
    ].join(' '),
    versions: { caption: 'Simulated impact by version', rows: s.versionComparisons },
  };
}

export async function decideChangeAction(
  tenantId: string,
  interfaceId: string,
  id: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(ChangeProposal, `/v1/change-proposals/${encodeURIComponent(id)}/decision`, {
    method: 'POST',
    body: { decision: text(fd, 'decision'), reason: text(fd, 'reason') },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/i/${interfaceId}`);
  return { done: `Proposal ${r.data.status.replace(/_/g, ' ')}.` };
}

// ------------------------------------------------------------------ access grants
export async function requestGrantAction(
  tenantId: string,
  applicationId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    consumerApplicationId: applicationId,
    interfaceId: text(fd, 'interfaceId'),
    environment: text(fd, 'environment'),
    operations: all(fd, 'operations').length
      ? all(fd, 'operations')
      : lines(text(fd, 'operationsText')),
    justification: text(fd, 'justification'),
  };
  const r = await api(AccessGrant, '/v1/access-grants', {
    method: 'POST',
    body,
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  return {
    nextKey: randomUUID(),
    done: 'Access requested. Someone else with approval rights must decide.',
  };
}

export async function decideGrantAction(
  tenantId: string,
  applicationId: string,
  id: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(AccessGrant, `/v1/access-grants/${encodeURIComponent(id)}/decision`, {
    method: 'POST',
    body: {
      decision: text(fd, 'decision'),
      reason: text(fd, 'reason'),
      expiresInDays: Number(text(fd, 'expiresInDays') || '30'),
    },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  return { done: `Access ${r.data.status}.` };
}

export async function revokeGrantAction(
  tenantId: string,
  applicationId: string,
  id: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(AccessGrant, `/v1/access-grants/${encodeURIComponent(id)}/revoke`, {
    method: 'POST',
    body: { reason: text(fd, 'reason') },
    tenantId,
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  return { done: 'Access revoked. New tokens are refused immediately.' };
}

export async function issueCredentialAction(
  tenantId: string,
  applicationId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    ServiceCredentialIssued,
    `/v1/applications/${encodeURIComponent(applicationId)}/service-credentials`,
    {
      method: 'POST',
      body: { environment: text(fd, 'environment') },
      tenantId,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  // Shown once in the confirmation; never stored by the web app.
  return {
    done: `Client id ${r.data.clientId} — secret ${r.data.clientSecret}. Store the secret in the deployed application now; it will not be shown again.`,
  };
}
