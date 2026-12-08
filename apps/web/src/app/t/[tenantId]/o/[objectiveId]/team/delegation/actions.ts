'use server';
import type { z } from 'zod';
import {
  TeamAssignment,
  TeamAssignmentAggregate,
  TeamAssignmentReconciliation,
  TeamAssignmentResolution,
  TeamAssignmentResult,
} from '@aicos/contracts';
import { revalidatePath } from 'next/cache';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { microsOf, pathsOf } from './model';

const enc = encodeURIComponent;
const page = (t: string, o: string) => `/t/${t}/o/${o}/team/delegation`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** One POST to the API, then the page re-reads; a refusal keeps the typed values. */
async function post<S extends z.ZodType>(
  schema: S,
  tenantId: string,
  objectiveId: string,
  path: string,
  body: Record<string, unknown>,
  values: Record<string, string>,
  done: (data: z.infer<S>) => string,
  ifMatch?: number,
): Promise<FormState> {
  const r = await api(schema, path, {
    method: 'POST',
    tenantId,
    body,
    canWriteCookies: true,
    ...(ifMatch === undefined ? {} : { ifMatch }),
  });
  revalidatePath(page(tenantId, objectiveId));
  if (!r.ok) return fromProblem(r.problem, values);
  return { done: done(r.data) };
}

/**
 * A steward of the leader proposes bounded child work under the leader's active mandate. The
 * request id is fixed when the form renders, so a retried submit returns the original proposal.
 */
export async function proposeDelegationAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  leaderKey: string,
  clientRequestId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    childKey: text(fd, 'childKey'),
    summary: text(fd, 'summary'),
    paths: text(fd, 'paths'),
    cap: text(fd, 'cap'),
    hours: text(fd, 'hours'),
  };
  const cap = microsOf(values.cap);
  const hours = Number(values.hours);
  const fieldErrors: Record<string, string> = {};
  if (cap === null) fieldErrors.cap = 'Enter a dollar amount above zero, such as 0.50.';
  if (!Number.isInteger(hours) || hours < 1 || hours > 720)
    fieldErrors.hours = 'Enter whole hours from 1 to 720.';
  if (Object.keys(fieldErrors).length) return { fieldErrors, values };
  return post(
    TeamAssignment,
    tenantId,
    objectiveId,
    `/v1/objectives/${enc(objectiveId)}/team-assignments`,
    {
      draftId,
      leaderKey,
      childKey: values.childKey,
      clientRequestId,
      scope: { summary: values.summary, paths: pathsOf(values.paths) },
      capMicros: cap,
      expiresAt: new Date(Date.now() + hours * 3_600_000).toISOString(),
    },
    values,
    (d) => `Proposed delegation to ${d.child.title ?? d.child.key}. It waits for review.`,
  );
}

/** Approve or reject a proposal (the parent sponsor, or an owner or admin). */
export async function reviewDelegationAction(
  tenantId: string,
  objectiveId: string,
  id: string,
  generation: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { decision: text(fd, 'decision'), note: text(fd, 'note') };
  return post(
    TeamAssignment,
    tenantId,
    objectiveId,
    `/v1/team-assignments/${enc(id)}/review`,
    { decision: values.decision, ...(values.note.trim() ? { note: values.note } : {}) },
    values,
    (d) => (d.status === 'approved' ? 'Approved. Admit it to reserve its cap.' : 'Rejected.'),
    generation,
  );
}

/** Admit an approved delegation: a separate decision that reserves its cap. Starts nothing. */
export async function admitDelegationAction(
  tenantId: string,
  objectiveId: string,
  id: string,
  generation: number,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  return post(
    TeamAssignment,
    tenantId,
    objectiveId,
    `/v1/team-assignments/${enc(id)}/admission`,
    {},
    {},
    () => 'Admitted. Its cap is reserved; a steward of the child binds the run that does it.',
    generation,
  );
}

/** Remove a delegation; its run's further effects are refused from now on. */
export async function removeDelegationAction(
  tenantId: string,
  objectiveId: string,
  id: string,
  generation: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { reason: text(fd, 'reason') };
  return post(
    TeamAssignment,
    tenantId,
    objectiveId,
    `/v1/team-assignments/${enc(id)}/removal`,
    values,
    values,
    () => 'Removed. Its run can make no further effects.',
    generation,
  );
}

/** A steward of the child binds the one run started after admission. */
export async function bindDelegationRunAction(
  tenantId: string,
  objectiveId: string,
  id: string,
  generation: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { runId: text(fd, 'runId').trim() };
  if (!UUID.test(values.runId))
    return { fieldErrors: { runId: 'Paste the run id (a UUID).' }, values };
  return post(
    TeamAssignment,
    tenantId,
    objectiveId,
    `/v1/team-assignments/${enc(id)}/child-run`,
    { runId: values.runId.toLowerCase() },
    values,
    () => 'Run bound to this delegation.',
    generation,
  );
}

/** A steward of the child stages one file the bound run produced, against its exact base. */
export async function stageResultAction(
  tenantId: string,
  objectiveId: string,
  id: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    path: text(fd, 'path').trim(),
    baseDigest: text(fd, 'baseDigest').trim(),
    artifactId: text(fd, 'artifactId').trim(),
  };
  const fieldErrors: Record<string, string> = {};
  if (values.baseDigest && !DIGEST.test(values.baseDigest))
    fieldErrors.baseDigest = 'Paste the base digest (sha256:…), or leave it empty for a new file.';
  if (!UUID.test(values.artifactId)) fieldErrors.artifactId = 'Paste the artifact id (a UUID).';
  if (Object.keys(fieldErrors).length) return { fieldErrors, values };
  return post(
    TeamAssignmentResult,
    tenantId,
    objectiveId,
    `/v1/team-assignments/${enc(id)}/results`,
    {
      path: values.path,
      baseDigest: values.baseDigest || null,
      artifactId: values.artifactId.toLowerCase(),
    },
    values,
    (d) => `Staged ${d.path}.`,
  );
}

/** The parent sponsor (or an owner or admin) chooses one of conflicting results. Final. */
export async function resolveConflictAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  leaderKey: string,
  path: string,
  baseDigest: string | null,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { resultId: text(fd, 'resultId'), note: text(fd, 'note') };
  return post(
    TeamAssignmentResolution,
    tenantId,
    objectiveId,
    `/v1/objectives/${enc(objectiveId)}/team-assignments/resolutions`,
    {
      draftId,
      leaderKey,
      path,
      baseDigest,
      resultId: values.resultId,
      ...(values.note.trim() ? { note: values.note } : {}),
    },
    values,
    () => `Conflict on ${path} resolved.`,
  );
}

/** Close descendants of a stopped, expired or finished parent and settle what they charged. */
export async function reconcileDelegationsAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  leaderKey: string,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  return post(
    TeamAssignmentReconciliation,
    tenantId,
    objectiveId,
    `/v1/objectives/${enc(objectiveId)}/team-assignments/reconciliation`,
    { draftId, leaderKey },
    {},
    (d) => {
      const open = d.reconciled.filter((r) => r.disposition === 'reconciliation_required').length;
      return `Reconciled ${d.reconciled.length} delegation${d.reconciled.length === 1 ? '' : 's'}${
        open ? `; ${open} keep a charge of unknown outcome until it is settled` : ''
      }.`;
    },
  );
}

/** An independent reviewer's aggregate decision on the pinned results they opened. */
export async function aggregateReviewAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  leaderKey: string,
  criteria: string[],
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const met = new Set(fd.getAll('met').map(String));
  const resultIds = fd.getAll('resultIds').map(String);
  const values = {
    decision: text(fd, 'decision'),
    note: text(fd, 'note'),
    resultIds: resultIds.join('\n'),
    met: [...met].join('\n'),
  };
  if (resultIds.length === 0)
    return { fieldErrors: { resultIds: 'Select the results this decision covers.' }, values };
  return post(
    TeamAssignmentAggregate,
    tenantId,
    objectiveId,
    `/v1/objectives/${enc(objectiveId)}/team-assignments/reviews`,
    {
      draftId,
      leaderKey,
      decision: values.decision,
      note: values.note,
      resultIds,
      criteria: criteria.map((criterion, i) => ({ criterion, met: met.has(String(i)) })),
    },
    values,
    (d) => (d.decision === 'accepted' ? 'Accepted and recorded.' : 'Returned and recorded.'),
  );
}
