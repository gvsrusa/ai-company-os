'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import {
  ApprovalRequest,
  ChangeRecord,
  OperationsSettings,
  PolicyAttestation,
  SecurityAlertSyncResult,
  ServiceOwner,
  Signal,
  SignalIntake,
  SignalSource,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

const companyPage = (tenantId: string, companyId: string) =>
  `/t/${tenantId}/c/${companyId}/incidents`;
const signalPage = (tenantId: string, signalId: string) => `/t/${tenantId}/s/${signalId}`;
const enc = encodeURIComponent;

/** Reports a signal; at or above the company's threshold a remediation task is created. */
export async function reportSignalAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    kind: text(fd, 'kind'),
    severity: text(fd, 'severity'),
    title: text(fd, 'title'),
    details: text(fd, 'details'),
    applicationId: text(fd, 'applicationId'),
    environment: text(fd, 'environment'),
  };
  const r = await api(SignalIntake, `/v1/companies/${enc(companyId)}/signals`, {
    method: 'POST',
    body: {
      kind: values.kind,
      severity: values.severity,
      title: values.title,
      details: values.details,
      ...(values.applicationId ? { applicationId: values.applicationId } : {}),
      // Empty means "not reported" (omitted), never "any environment" (ADR-0064).
      ...(values.environment ? { environment: values.environment } : {}),
    },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values);
  redirect(signalPage(tenantId, r.data.signal.id));
}

export async function triageSignalAction(
  tenantId: string,
  signalId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(Signal, `/v1/signals/${enc(signalId)}`, {
    method: 'PATCH',
    body: { applicationId: text(fd, 'applicationId') },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(signalPage(tenantId, signalId));
  if (!r.ok) return fromProblem(r.problem, { applicationId: text(fd, 'applicationId') });
  return {
    done: r.data.taskId ? 'Assigned; a remediation task was created.' : 'Assigned.',
  };
}

export async function closeSignalAction(
  tenantId: string,
  signalId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const changeRecordId = text(fd, 'changeRecordId');
  const r = await api(Signal, `/v1/signals/${enc(signalId)}/close`, {
    method: 'POST',
    body: { resolution: text(fd, 'resolution'), ...(changeRecordId ? { changeRecordId } : {}) },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(signalPage(tenantId, signalId));
  if (!r.ok) return fromProblem(r.problem, { resolution: text(fd, 'resolution'), changeRecordId });
  return { done: 'Closed.' };
}

export async function createChangeRecordAction(
  tenantId: string,
  taskId: string,
  signalId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    summary: text(fd, 'summary'),
    rollbackPlan: text(fd, 'rollbackPlan'),
    risk: text(fd, 'risk'),
    verificationPlan: text(fd, 'verificationPlan'),
  };
  const r = await api(ChangeRecord, `/v1/tasks/${enc(taskId)}/change-records`, {
    method: 'POST',
    body: { ...values, signalId },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  revalidatePath(signalPage(tenantId, signalId));
  if (!r.ok) return fromProblem(r.problem, values);
  return { done: 'Change record created as a draft.' };
}

/** approve | implement | verify | rollback on a change record. */
export async function changeStepAction(
  tenantId: string,
  signalId: string,
  changeRecordId: string,
  step: 'approve' | 'implement' | 'verify' | 'rollback',
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body =
    step === 'verify'
      ? {
          summary: text(fd, 'summary'),
          ...(text(fd, 'artifactUri') ? { artifactUri: text(fd, 'artifactUri') } : {}),
        }
      : step === 'rollback'
        ? {
            reason: text(fd, 'reason'),
            ...(text(fd, 'deploymentId') ? { deploymentId: text(fd, 'deploymentId') } : {}),
          }
        : {};
  const r = await api(ChangeRecord, `/v1/change-records/${enc(changeRecordId)}/${step}`, {
    method: 'POST',
    body,
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(signalPage(tenantId, signalId));
  if (!r.ok) return fromProblem(r.problem, body as Record<string, string>);
  return { done: `The change record is now ${r.data.status.replace('_', ' ')}.` };
}

/** Asks for a high-risk change to be approved (change.implement). */
export async function requestChangeApprovalAction(
  tenantId: string,
  companyId: string,
  changeRecordId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(ApprovalRequest, `/v1/companies/${enc(companyId)}/approval-requests`, {
    method: 'POST',
    body: { action: 'change.implement', target: { changeRecordId }, reason: text(fd, 'reason') },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, { reason: text(fd, 'reason') });
  redirect(`/t/${tenantId}/approvals/${r.data.id}`);
}

export async function setThresholdAction(
  tenantId: string,
  companyId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(OperationsSettings, `/v1/companies/${enc(companyId)}/operations-settings`, {
    method: 'PUT',
    body: { severityThreshold: text(fd, 'severityThreshold') },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(companyPage(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, { severityThreshold: text(fd, 'severityThreshold') });
  return { done: `Tasks are now created for ${r.data.severityThreshold} and above.` };
}

export async function createSignalSourceAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { name: text(fd, 'name'), secretRef: text(fd, 'secretRef') };
  const r = await api(SignalSource, `/v1/companies/${enc(companyId)}/signal-sources`, {
    method: 'POST',
    body: values,
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  revalidatePath(companyPage(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, values);
  return { done: `Source created. Deliver signed signals to ${r.data.webhookPath}.` };
}

export async function syncSecurityAlertsAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const repositoryId = text(fd, 'repositoryId');
  const r = await api(
    SecurityAlertSyncResult,
    `/v1/repositories/${enc(repositoryId)}/sync-security-alerts`,
    { method: 'POST', body: {}, tenantId, canWriteCookies: true },
  );
  revalidatePath(companyPage(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, { repositoryId });
  const d = r.data;
  return {
    done:
      d.outcome === 'synced'
        ? `GitHub reports ${d.openAlerts} open alert(s): ${d.recorded} new, ${d.closed} closed.`
        : d.outcome === 'partial'
          ? `Partial read: ${d.detail} ${d.recorded} new alert(s) recorded.`
          : d.outcome === 'not_enabled'
            ? `Dependabot alerts are not enabled for this repository (${d.detail}).`
            : `The read failed: ${d.detail}`,
  };
}

export async function setOnCallAction(
  tenantId: string,
  companyId: string,
  applicationId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const onCallUserId = text(fd, 'onCallUserId') || null;
  const r = await api(ServiceOwner, `/v1/applications/${enc(applicationId)}/on-call`, {
    method: 'PUT',
    body: { onCallUserId },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(companyPage(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, { onCallUserId: onCallUserId ?? '' });
  return { done: 'On-call updated.' };
}

export async function attestPolicyAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { subject: text(fd, 'subject'), note: text(fd, 'note') };
  const r = await api(PolicyAttestation, `/v1/companies/${enc(companyId)}/policy-attestations`, {
    method: 'POST',
    body: values,
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  revalidatePath(companyPage(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, values);
  return { done: `Attested until ${r.data.expiresAt.slice(0, 10)}.` };
}
