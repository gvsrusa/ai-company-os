'use server';

import { randomUUID } from 'node:crypto';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import {
  Department,
  Objective,
  Project,
  Requirement,
  RequirementLink,
  Task,
  TaskDependency,
  TaskTransitionResult,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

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
  if (!r.ok) return r.status === 412 ? { error: STALE } : fromProblem(r.problem, values(fd));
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
  if (!r.ok) return r.status === 412 ? { error: STALE } : fromProblem(r.problem, values(fd));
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
  if (!r.ok) return r.status === 412 ? { error: STALE } : fromProblem(r.problem, values(fd));
  return { done: r.data.objectiveId ? 'Linked to the objective.' : 'Objective link removed.' };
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
  if (!r.ok) return r.status === 412 ? { error: STALE } : fromProblem(r.problem, values(fd));
  return { done: r.data.reviewerUserId ? 'Reviewer assigned.' : 'Reviewer removed.' };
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
  const body = { to: text(fd, 'to'), reason: text(fd, 'reason') };
  const r = await api(TaskTransitionResult, `/v1/tasks/${encodeURIComponent(taskId)}/transitions`, {
    method: 'POST',
    body,
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  if (!r.ok) {
    if (r.status === 412) return { error: STALE };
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
  if (!r.ok) return r.status === 412 ? { error: STALE } : fromProblem(r.problem, values(fd));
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
