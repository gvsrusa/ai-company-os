'use server';

import { randomUUID } from 'node:crypto';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import {
  Department,
  Objective,
  ObjectiveDetail,
  Project,
  Requirement,
  RequirementLink,
  Task,
  TaskDependency,
  TaskDetail,
  TaskTransitionResult,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { STALE as STALE_SHOWN, fromProblem, text, type FormState } from '@/server/forms';

/** Organization, objectives, task dependencies and reviewers (ORG-002, ORG-003, WORK-002). */
const values = (fd: FormData) => {
  const v: Record<string, string> = {};
  for (const [k, val] of fd.entries())
    if (typeof val === 'string' && !k.startsWith('$') && k !== 'idempotencyKey') v[k] = val;
  return v;
};
const opt = (s: string) => (s.trim() === '' ? null : s.trim());
/** A person picker: a member chosen from the tenant directory, or none. */
const person = (fd: FormData, name: string) => opt(text(fd, name));
const STALE =
  'This record changed since you opened it. The page shows the current version; review it and try again.';
/** A 412 keeps the person's draft and shows the record as it is now, so nothing typed is lost. */
async function staleWithCurrent(
  v: Record<string, string>,
  current: () => Promise<FormState['current'] | undefined>,
): Promise<FormState> {
  const now = await current().catch(() => undefined);
  return now ? { error: STALE_SHOWN, values: v, current: now } : { error: STALE, values: v };
}
const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
async function currentTask(tenantId: string, taskId: string) {
  const r = await api(TaskDetail, `/v1/tasks/${encodeURIComponent(taskId)}`, { tenantId });
  if (!r.ok) return undefined;
  const t = r.data.task;
  return {
    title: 'The task',
    version: t.version,
    fields: [
      { label: 'State', value: t.state.replace('_', ' ') },
      { label: 'Title', value: t.title },
      { label: 'Description', value: t.description || 'None' },
      {
        label: 'Acceptance criteria',
        value: t.acceptanceCriteria.length ? t.acceptanceCriteria.join('; ') : 'None',
      },
    ],
  };
}

export async function createDepartmentAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    slug: text(fd, 'slug').trim(),
    name: text(fd, 'name'),
    parentDepartmentId: opt(text(fd, 'parentDepartmentId')),
    managerUserId: person(fd, 'managerUserId'),
  };
  const r = await api(Department, `/v1/companies/${encodeURIComponent(companyId)}/departments`, {
    method: 'POST',
    body,
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/c/${companyId}`);
  return { nextKey: randomUUID(), done: `Added department ${r.data.name}.` };
}

export async function updateDepartmentAction(
  tenantId: string,
  companyId: string,
  departmentId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    name: text(fd, 'name'),
    parentDepartmentId: opt(text(fd, 'parentDepartmentId')),
    managerUserId: person(fd, 'managerUserId'),
  };
  const r = await api(Department, `/v1/departments/${encodeURIComponent(departmentId)}`, {
    method: 'PATCH',
    body,
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/c/${companyId}`);
  if (!r.ok)
    return r.status === 412
      ? { error: STALE, values: values(fd) }
      : fromProblem(r.problem, values(fd));
  return { done: `Saved ${r.data.name} (version ${r.data.version}).` };
}

export async function createObjectiveAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    title: text(fd, 'title'),
    description: text(fd, 'description'),
    targetDate: opt(text(fd, 'targetDate')),
  };
  const r = await api(Objective, `/v1/companies/${encodeURIComponent(companyId)}/objectives`, {
    method: 'POST',
    body,
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  redirect(`/t/${tenantId}/o/${r.data.id}`);
}

export async function updateObjectiveAction(
  tenantId: string,
  objectiveId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const owner = person(fd, 'ownerUserId');
  const body = {
    title: text(fd, 'title'),
    description: text(fd, 'description'),
    status: text(fd, 'status'),
    targetDate: opt(text(fd, 'targetDate')),
    ...(owner ? { ownerUserId: owner } : {}),
  };
  const r = await api(Objective, `/v1/objectives/${encodeURIComponent(objectiveId)}`, {
    method: 'PATCH',
    body,
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/o/${objectiveId}`);
  if (!r.ok)
    return r.status === 412
      ? staleWithCurrent(values(fd), async () => {
          const c = await api(
            ObjectiveDetail,
            `/v1/objectives/${encodeURIComponent(objectiveId)}`,
            {
              tenantId,
            },
          );
          if (!c.ok) return undefined;
          const o = c.data.objective;
          return {
            title: 'The objective',
            version: o.version,
            fields: [
              { label: 'Title', value: o.title },
              { label: 'Description', value: o.description || 'None' },
              { label: 'Status', value: o.status },
              { label: 'Target date', value: o.targetDate ?? 'None' },
            ],
          };
        })
      : fromProblem(r.problem, values(fd));
  return { done: `Saved (version ${r.data.version}).` };
}

export async function linkObjectiveAction(
  tenantId: string,
  projectId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(Project, `/v1/projects/${encodeURIComponent(projectId)}`, {
    method: 'PATCH',
    body: { objectiveId: opt(text(fd, 'objectiveId')) },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/p/${projectId}`);
  if (!r.ok)
    return r.status === 412
      ? { error: STALE, values: values(fd) }
      : fromProblem(r.problem, values(fd));
  return { done: r.data.objectiveId ? 'Linked to the objective.' : 'Objective link removed.' };
}

/**
 * From an objective: link one of the company's projects to it. The option value carries the
 * project version the person saw ("id:version"), so a concurrent edit is a 412, not an overwrite.
 */
export async function linkProjectToObjectiveAction(
  tenantId: string,
  objectiveId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const [projectId = '', v = ''] = text(fd, 'project').split(':');
  const version = Number.parseInt(v, 10);
  if (!projectId || !Number.isInteger(version))
    return { error: 'Choose a project.', fieldErrors: { project: 'Choose a project.' } };
  const r = await api(Project, `/v1/projects/${encodeURIComponent(projectId)}`, {
    method: 'PATCH',
    body: { objectiveId },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/o/${objectiveId}`);
  revalidatePath(`/t/${tenantId}/p/${projectId}`);
  if (!r.ok)
    return r.status === 412
      ? { error: STALE, values: values(fd) }
      : fromProblem(r.problem, values(fd));
  return { done: `Linked ${r.data.name}.` };
}

export async function setReviewerAction(
  tenantId: string,
  taskId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(Task, `/v1/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: { reviewerUserId: person(fd, 'reviewerUserId') },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  if (!r.ok)
    return r.status === 412
      ? { error: STALE, values: values(fd) }
      : fromProblem(r.problem, values(fd));
  return { done: r.data.reviewerUserId ? 'Reviewer assigned.' : 'Reviewer removed.' };
}

/**
 * Title, description and acceptance criteria of a task, and its repository and design brief
 * while it has not run yet (WORK-002); If-Match guards the edit.
 */
export async function updateTaskAction(
  tenantId: string,
  taskId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    title: text(fd, 'title'),
    description: text(fd, 'description'),
    acceptanceCriteria: lines(text(fd, 'acceptanceCriteria')),
    // Offered only before the first run; the API refuses a change after it.
    ...(fd.has('repositoryId') ? { repositoryId: text(fd, 'repositoryId') || null } : {}),
    ...(fd.has('designBriefId') ? { designBriefId: text(fd, 'designBriefId') || null } : {}),
  };
  const r = await api(Task, `/v1/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body,
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  if (!r.ok)
    return r.status === 412
      ? staleWithCurrent(values(fd), () => currentTask(tenantId, taskId))
      : fromProblem(r.problem, values(fd));
  return { done: `Saved (version ${r.data.version}).` };
}

export async function addDependencyAction(
  tenantId: string,
  taskId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(TaskDependency, `/v1/tasks/${encodeURIComponent(taskId)}/dependencies`, {
    method: 'POST',
    body: { dependsOnTaskId: text(fd, 'dependsOnTaskId'), reason: text(fd, 'reason') },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  return { nextKey: randomUUID(), done: 'Dependency added.' };
}

export async function removeDependencyAction(
  tenantId: string,
  taskId: string,
  dependsOnTaskId: string,
  _p: FormState,
): Promise<FormState> {
  const r = await api(
    z.null(),
    `/v1/tasks/${encodeURIComponent(taskId)}/dependencies/${encodeURIComponent(dependsOnTaskId)}`,
    { method: 'DELETE', tenantId, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  return { done: 'Dependency removed.' };
}

/**
 * Human task transition. An acceptance lists the dependents it unblocked; they stay where they
 * are until a person moves them (nothing changes state on its own).
 */
export async function transitionTaskAction(
  tenantId: string,
  taskId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const to = text(fd, 'to');
  // ADR-0073: an acceptance records the run reviewed and the evidence that informed it, or an
  // explicit statement that none did; the form asks for exactly one of the two.
  const accept = to === 'accepted';
  const evidenceIds = fd.getAll('evidenceIds').filter((v): v is string => typeof v === 'string');
  const noEvidenceCited = fd.get('noEvidenceCited') === 'true';
  if (accept && evidenceIds.length === 0 && !noEvidenceCited)
    return {
      error: 'Fix the highlighted fields and try again.',
      fieldErrors: {
        noEvidenceCited:
          'Select the evidence that informed your decision, or confirm that none did.',
      },
      values: values(fd),
    };
  if (accept && evidenceIds.length > 0 && noEvidenceCited)
    return {
      error: 'Fix the highlighted fields and try again.',
      fieldErrors: {
        noEvidenceCited: 'You selected evidence. Clear this, or clear the evidence.',
      },
      values: values(fd),
    };
  // ADR-0105: with "record criterion assessment" ticked, every criterion shown is sent: ticked
  // evidence makes it supported, none ticked records it as not assessed. Unticked, none is sent.
  const criterionAssessments: {
    position: number;
    criterion: string;
    assessment: 'supported' | 'unassessed';
    evidenceIds: string[];
  }[] = [];
  if (accept && fd.get('criterionAssessments') === 'true') {
    const notCited: Record<string, string> = {};
    for (let i = 0; fd.has(`criterionText-${i}`); i++) {
      const ids = fd.getAll(`criterion-${i}`).filter((v): v is string => typeof v === 'string');
      if (ids.some((id) => !evidenceIds.includes(id)))
        notCited[`criterion-${i}`] =
          'Select this evidence under "Evidence that informed your decision" too, or untick it here.';
      criterionAssessments.push({
        position: i,
        criterion: text(fd, `criterionText-${i}`),
        assessment: ids.length ? 'supported' : 'unassessed',
        evidenceIds: ids,
      });
    }
    if (Object.keys(notCited).length)
      return {
        error: 'Fix the highlighted fields and try again.',
        fieldErrors: notCited,
        values: values(fd),
      };
  }
  const reviewedRunId = text(fd, 'reviewedRunId');
  // ADR-0186: "<run id>:<key>,<key>…" (the corrected knowledge shown for the selected run) or
  // "none" (no specific run), written by the form's knowledge panel; empty while it is loading.
  const knowledgeField = text(fd, 'reviewedKnowledge');
  const knowledgeSep = knowledgeField.indexOf(':');
  const knowledgeRun = knowledgeSep > 0 ? knowledgeField.slice(0, knowledgeSep) : '';
  if (
    accept &&
    fd.has('reviewedKnowledge') &&
    (reviewedRunId ? knowledgeRun !== reviewedRunId : knowledgeField !== 'none')
  )
    return {
      error: 'Fix the highlighted fields and try again.',
      fieldErrors: {
        reviewedRunId:
          'The knowledge check for this run has not finished. Wait for it (or try it again), then accept.',
      },
      values: values(fd),
    };
  // ADR-0080: "<id>:<head>:sha256:<hex>" as shown in the form, or "none" (reviewed no pull request).
  const prField = text(fd, 'reviewedPullRequest');
  const [pullRequestId, headSha, ...digest] = prField.split(':');
  const body = {
    to,
    reason: text(fd, 'reason'),
    ...(accept
      ? {
          ...(reviewedRunId ? { reviewedRunId } : {}),
          ...(evidenceIds.length ? { evidenceIds } : { noEvidenceCited: true }),
          ...(criterionAssessments.length ? { criterionAssessments } : {}),
          ...(fd.has('reviewedKnowledge')
            ? {
                reviewedKnowledge: reviewedRunId
                  ? {
                      basis: 'run' as const,
                      runId: reviewedRunId,
                      correctionKeys: knowledgeField
                        .slice(knowledgeSep + 1)
                        .split(',')
                        .filter(Boolean),
                    }
                  : { basis: 'no_run' as const },
              }
            : {}),
          ...(prField === 'none'
            ? { noPullRequestReviewed: true }
            : prField && pullRequestId && headSha
              ? {
                  reviewedPullRequest: {
                    pullRequestId,
                    headSha,
                    checksObservationSha256: digest.join(':'),
                  },
                }
              : {}),
        }
      : {}),
  };
  const r = await api(TaskTransitionResult, `/v1/tasks/${encodeURIComponent(taskId)}/transitions`, {
    method: 'POST',
    body,
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  if (!r.ok) {
    if (r.status === 412) return staleWithCurrent(values(fd), () => currentTask(tenantId, taskId));
    // ADR-0186: nothing was accepted; the form's knowledge panel reads the run again on its reset
    // and marks what changed, so the reviewer can check it and accept deliberately.
    if (r.problem.code === 'review_knowledge_changed')
      return { error: r.problem.detail, values: values(fd) };
    return fromProblem(r.problem, values(fd));
  }
  if (r.data.unblockedDependents.length > 0)
    return {
      done: `Accepted. These tasks no longer wait on anything and can be moved on: ${r.data.unblockedDependents
        .map((d) => `"${d.title}" (${d.state.replace('_', ' ')})`)
        .join(', ')}.`,
    };
  return { done: TRANSITION_DONE[body.to] ?? 'Task updated.' };
}

const TRANSITION_DONE: Record<string, string> = {
  ready: 'The task is ready for work.',
  blocked: 'The task is marked blocked.',
  accepted: 'The work is accepted.',
  cancelled: 'The task is cancelled.',
};

// ------------------------------------------------------------------ requirements (WORK-004)
export async function createRequirementAction(
  tenantId: string,
  projectId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(Requirement, `/v1/projects/${encodeURIComponent(projectId)}/requirements`, {
    method: 'POST',
    body: { statement: text(fd, 'statement'), rationale: text(fd, 'rationale') },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/p/${projectId}`);
  return { nextKey: randomUUID(), done: `Added ${r.data.key}.` };
}

export async function updateRequirementAction(
  tenantId: string,
  requirementId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body: Record<string, string> = { rationale: text(fd, 'rationale') };
  if (fd.has('statement')) body.statement = text(fd, 'statement');
  if (text(fd, 'status')) body.status = text(fd, 'status');
  const r = await api(Requirement, `/v1/requirements/${encodeURIComponent(requirementId)}`, {
    method: 'PATCH',
    body,
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/r/${requirementId}`);
  if (!r.ok)
    return r.status === 412
      ? { error: STALE, values: values(fd) }
      : fromProblem(r.problem, values(fd));
  return { done: `Saved ${r.data.key} (version ${r.data.version}).` };
}

export async function linkRequirementAction(
  tenantId: string,
  requirementId: string,
  subjectType: 'task' | 'design_brief' | 'pull_request' | 'evidence' | 'interface_version',
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    RequirementLink,
    `/v1/requirements/${encodeURIComponent(requirementId)}/links`,
    {
      method: 'POST',
      body: { subjectType, subjectId: text(fd, 'subjectId') },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/r/${requirementId}`);
  return { nextKey: randomUUID(), done: 'Linked.' };
}

export async function unlinkRequirementAction(
  tenantId: string,
  requirementId: string,
  linkId: string,
  _p: FormState,
): Promise<FormState> {
  const r = await api(
    z.null(),
    `/v1/requirements/${encodeURIComponent(requirementId)}/links/${encodeURIComponent(linkId)}`,
    { method: 'DELETE', tenantId, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}/r/${requirementId}`);
  return { done: 'Link removed.' };
}
