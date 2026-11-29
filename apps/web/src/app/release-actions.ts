'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import {
  ApplicationReleasePolicy,
  ApprovalRequest,
  BuildSyncResult,
  CiHistoryLoadResult,
  Deployment,
  DeploymentVerification,
} from '@aicos/contracts';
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
  if (!r.ok && r.problem.code === 'approval_required')
    return { error: 'This environment needs an approved request first. Use Request approval.' };
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: `Promoted. The deployment is ${r.data.status.replace('_', ' ')}.` };
}

/**
 * "Deploy this artifact" (ADR-0087): requests a deployment of exactly one recorded build artifact.
 * Only its id is sent; the API takes build, repository, revision and digest from it, so another
 * build of the same revision and digest is never credited instead. Opens the new deployment.
 */
export async function requestDeploymentAction(
  tenantId: string,
  applicationId: string,
  artifactId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const environment = text(fd, 'environment');
  if (!environment)
    return {
      fieldErrors: { environment: 'Choose the environment.' },
      values: { environment },
    };
  const r = await api(
    Deployment,
    `/v1/applications/${encodeURIComponent(applicationId)}/deployments`,
    {
      method: 'POST',
      body: { environment, artifactId },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  if (!r.ok) return fromProblem(r.problem, { environment });
  redirect(`/t/${tenantId}/d/${r.data.id}`);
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

/**
 * Links a signal or a remediation change record to this deployment (ADR-0064). The option value
 * names the kind: `signal:<id>` or `change:<id>`. The API refuses records of another application
 * or environment (422) and says why.
 */
export async function linkToDeploymentAction(
  tenantId: string,
  deploymentId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const target = text(fd, 'target');
  const note = text(fd, 'note').trim();
  const [kind, id] = target.split(':');
  if (!id || (kind !== 'signal' && kind !== 'change'))
    return { error: 'Choose a signal or change record to link.', values: { target, note } };
  const r = await api(
    DeploymentVerification,
    `/v1/deployments/${encodeURIComponent(deploymentId)}/verification-links`,
    {
      method: 'POST',
      body: {
        ...(kind === 'signal' ? { signalId: id } : { changeRecordId: id }),
        ...(note ? { note } : {}),
      },
      tenantId,
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/d/${deploymentId}`);
  if (!r.ok) return fromProblem(r.problem, { target, note });
  return { done: kind === 'signal' ? 'Signal linked.' : 'Change record linked.' };
}

/** "2026-11-28 14:30" (UTC) or a full ISO timestamp; anything else is sent as typed. */
function observedAt(raw: string) {
  const v = raw.trim();
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?$/.exec(v);
  return m ? `${m[1]}T${m[2]}${m[3] ?? ':00'}Z` : v;
}

/** Records a post-release check (or a correction of one) of a deployment that went live. */
export async function recordCheckAction(
  tenantId: string,
  deploymentId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    checked: text(fd, 'checked'),
    observedAt: text(fd, 'observedAt'),
    outcome: text(fd, 'outcome'),
    evidenceUrls: text(fd, 'evidenceUrls'),
    correctsId: text(fd, 'correctsId'),
    addressesStagingInvalidation: text(fd, 'addressesStagingInvalidation'),
  };
  const evidenceIds = fd.getAll('evidenceIds').filter((v): v is string => typeof v === 'string');
  const urls = values.evidenceUrls
    .split(/\r?\n/)
    .map((u) => u.trim())
    .filter(Boolean);
  const r = await api(
    DeploymentVerification,
    `/v1/deployments/${encodeURIComponent(deploymentId)}/checks`,
    {
      method: 'POST',
      body: {
        checked: values.checked,
        observedAt: observedAt(values.observedAt),
        outcome: values.outcome,
        evidenceIds,
        evidenceUrls: urls,
        ...(values.correctsId ? { correctsId: values.correctsId } : {}),
        ...(values.addressesStagingInvalidation
          ? { addressesStagingInvalidation: values.addressesStagingInvalidation }
          : {}),
      },
      tenantId,
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/d/${deploymentId}`);
  if (!r.ok) return fromProblem(r.problem, values);
  return {
    done: `Recorded. The deployment is ${r.data.summary.status === 'unknown' ? 'not verified' : r.data.summary.status}.`,
  };
}

/**
 * Withdraws a wrong verification link (ADR-0068). The link stays as history; checks that cited
 * its evidence are flagged for correction. The reason is required and recorded.
 */
export async function withdrawLinkAction(
  tenantId: string,
  deploymentId: string,
  linkId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const reason = text(fd, 'reason').trim();
  if (!reason) return { fieldErrors: { reason: 'Say why the link is wrong.' }, values: { reason } };
  const r = await api(
    DeploymentVerification,
    `/v1/deployments/${encodeURIComponent(deploymentId)}/verification-links/${encodeURIComponent(linkId)}/withdraw`,
    { method: 'POST', body: { reason }, tenantId, canWriteCookies: true },
  );
  revalidatePath(`/t/${tenantId}/d/${deploymentId}`);
  if (!r.ok) return fromProblem(r.problem, { reason });
  const flagged = r.data.checks.filter((c) => c.reliesOnWithdrawnLinkIds.includes(linkId)).length;
  return {
    done: flagged
      ? `Link withdrawn. ${flagged === 1 ? 'One check relied' : `${flagged} checks relied`} on it; record a correction.`
      : 'Link withdrawn.',
  };
}

/**
 * Links a remediation task to the deciding failed check of a deployment (ADR-0076). The task
 * keeps its own lifecycle; the check's follow-up ends while the task is not cancelled.
 */
export async function linkRemediationTaskAction(
  tenantId: string,
  deploymentId: string,
  checkId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const taskId = text(fd, 'taskId');
  const note = text(fd, 'note').trim();
  if (!taskId) return { fieldErrors: { taskId: 'Choose a task.' }, values: { taskId, note } };
  const r = await api(
    DeploymentVerification,
    `/v1/deployments/${encodeURIComponent(deploymentId)}/checks/${encodeURIComponent(checkId)}/remediation-tasks`,
    {
      method: 'POST',
      body: { taskId, ...(note ? { note } : {}) },
      tenantId,
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/d/${deploymentId}`);
  if (!r.ok) return fromProblem(r.problem, { taskId, note });
  return { done: 'Remediation task linked to the failed check.' };
}

/**
 * Requests a rollback from the deciding failed check to an earlier release (ADR-0076). It only
 * creates a requested deployment: promoting it still needs its own approval in a gated
 * environment, which is asked for separately.
 */
export async function requestRollbackAction(
  tenantId: string,
  deploymentId: string,
  checkId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const targetDeploymentId = text(fd, 'targetDeploymentId');
  const note = text(fd, 'note').trim();
  if (!targetDeploymentId)
    return {
      fieldErrors: { targetDeploymentId: 'Choose the release to return to.' },
      values: { targetDeploymentId, note },
    };
  const r = await api(
    DeploymentVerification,
    `/v1/deployments/${encodeURIComponent(deploymentId)}/checks/${encodeURIComponent(checkId)}/rollbacks`,
    {
      method: 'POST',
      body: { targetDeploymentId, ...(note ? { note } : {}) },
      tenantId,
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/d/${deploymentId}`);
  if (!r.ok) return fromProblem(r.problem, { targetDeploymentId, note });
  return { done: 'Rollback requested. Its promotion still needs approval.' };
}

/**
 * Chooses the earlier deployment a requested rollback restores (ADR-0078). Revision, build and
 * artifact are taken from that deployment by the API; an approval of a different artifact lapses.
 */
export async function restoreDeploymentAction(
  tenantId: string,
  deploymentId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const restoresDeploymentId = text(fd, 'restoresDeploymentId');
  if (!restoresDeploymentId)
    return {
      fieldErrors: { restoresDeploymentId: 'Choose the deployment to restore.' },
      values: { restoresDeploymentId },
    };
  const r = await api(Deployment, `/v1/deployments/${encodeURIComponent(deploymentId)}`, {
    method: 'PATCH',
    body: { restoresDeploymentId },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/d/${deploymentId}`);
  if (!r.ok) return fromProblem(r.problem, { restoresDeploymentId });
  return { done: `This rollback now restores ${r.data.revision.slice(0, 12)}.` };
}

/**
 * "Promote this verified staging deployment" (ADR-0085): requests the production deployment of
 * exactly its artifact, bound to its deciding check, and opens it.
 */
export async function promoteVerifiedStagingAction(
  tenantId: string,
  stagingDeploymentId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    Deployment,
    `/v1/deployments/${encodeURIComponent(stagingDeploymentId)}/promote-verified-staging`,
    {
      method: 'POST',
      body: {},
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/d/${stagingDeploymentId}`);
  if (!r.ok) return fromProblem(r.problem, {});
  redirect(`/t/${tenantId}/d/${r.data.id}`);
}

/** Reads GitHub Actions runs for the recent pull request heads of one repository (ADR-0085). */
export async function syncBuildsAction(
  tenantId: string,
  applicationId: string,
  repositoryId: string,
  _p: FormState,
): Promise<FormState> {
  const r = await api(
    BuildSyncResult,
    `/v1/repositories/${encodeURIComponent(repositoryId)}/sync-builds`,
    { method: 'POST', body: {}, tenantId, canWriteCookies: true },
  );
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  if (!r.ok) return fromProblem(r.problem, {});
  const partial = r.data.revisions.filter((x) => x.coverage !== 'complete').length;
  const n = r.data.revisions.length;
  return {
    done:
      `Read ${n} revision${n === 1 ? '' : 's'}: ${r.data.recorded} new, ${r.data.updated} updated.` +
      (partial ? ` ${partial} not read completely.` : ''),
  };
}

/** Sets whether forward production releases need a verified staging deployment (ADR-0085). */
export async function setReleasePolicyAction(
  tenantId: string,
  applicationId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const requireVerifiedStaging = text(fd, 'requireVerifiedStaging') === 'required';
  const r = await api(
    ApplicationReleasePolicy,
    `/v1/applications/${encodeURIComponent(applicationId)}/release-policy`,
    {
      method: 'PUT',
      body: { requireVerifiedStaging },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  if (!r.ok)
    return fromProblem(r.problem, { requireVerifiedStaging: text(fd, 'requireVerifiedStaging') });
  return {
    done: r.data.requireVerifiedStaging
      ? 'Production now takes only artifacts verified in staging.'
      : 'Production no longer requires staging verification.',
  };
}

/**
 * "Load CI history" of a build or deployment (ADR-0091): every GitHub Actions attempt of its
 * revision's runs, within a request budget; loading again resumes where it stopped.
 */
export async function loadCiHistoryAction(
  tenantId: string,
  subject: 'builds' | 'deployments',
  id: string,
  page: string,
  _p: FormState,
): Promise<FormState> {
  const r = await api(CiHistoryLoadResult, `/v1/${subject}/${encodeURIComponent(id)}/ci-history`, {
    method: 'POST',
    body: {},
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page);
  if (!r.ok) return fromProblem(r.problem, {});
  const n = (o: string) => r.data.attempts.filter((a) => a.outcome === o).length;
  const gaps = n('missing') + n('refused') + n('mismatch');
  const left = n('not_read');
  return {
    done:
      `Read ${n('fetched')} earlier attempt${n('fetched') === 1 ? '' : 's'}: ${r.data.recorded} new build${r.data.recorded === 1 ? '' : 's'}.` +
      (gaps
        ? ` ${gaps} attempt${gaps === 1 ? '' : 's'} could not be recorded (shown as gaps).`
        : '') +
      (left ? ` ${left} not read yet; load again to continue.` : ''),
  };
}
