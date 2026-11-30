'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import {
  PLAN_REVIEW_ANSWER_MAX,
  PLAN_REVIEW_NOTE_MAX,
  PlanDraft,
  PlanDraftLaunchResult,
  PlanReview,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

/** Task plan drafts on the objective page (ADR-0059). */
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
const STALE =
  'This plan draft changed since you opened it. The page now shows the current version; review it and try again.';
const page = (tenantId: string, objectiveId: string) => `/t/${tenantId}/o/${objectiveId}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function draftPlanAction(
  tenantId: string,
  objectiveId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(PlanDraft, `/v1/objectives/${encodeURIComponent(objectiveId)}/plan-drafts`, {
    method: 'POST',
    body: {
      projectId: text(fd, 'projectId'),
      agentId: text(fd, 'agentId'),
      // ADR-0103: agreed requirements of the project to plan against (optional).
      ...(fd.getAll('requirementIds').length
        ? {
            requirementIds: fd
              .getAll('requirementIds')
              .filter((x): x is string => typeof x === 'string'),
          }
        : {}),
    },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, objectiveId));
  if (!r.ok) return { ...fromProblem(r.problem, values(fd)), nextKey: randomUUID() };
  return {
    nextKey: randomUUID(),
    done:
      r.data.status === 'failed'
        ? `The planning run could not start: ${r.data.failureReason ?? 'no reason recorded'}`
        : `${r.data.plannerName} is drafting a plan for ${r.data.projectName}.`,
  };
}

async function patchTask(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  version: number,
  edit: Record<string, unknown>,
  fd: FormData,
  done: string,
): Promise<FormState> {
  const r = await api(PlanDraft, `/v1/plan-drafts/${encodeURIComponent(draftId)}`, {
    method: 'PATCH',
    body: { tasks: [edit] },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, objectiveId));
  if (!r.ok)
    return r.status === 412
      ? { error: STALE, values: values(fd) }
      : fromProblem(r.problem, values(fd));
  return { done };
}

export async function editPlanTaskAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  version: number,
  key: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  return patchTask(
    tenantId,
    objectiveId,
    draftId,
    version,
    {
      key,
      title: text(fd, 'title'),
      description: text(fd, 'description'),
      acceptanceCriteria: lines(text(fd, 'acceptanceCriteria')),
      dependsOn: fd.getAll('dependsOn').filter((x): x is string => typeof x === 'string'),
      selected: text(fd, 'selected') === 'true',
      // ADR-0103: present only when the draft has requirements to map to.
      ...(text(fd, 'hasRequirements') === 'true'
        ? {
            requirementIds: fd
              .getAll('requirementIds')
              .filter((x): x is string => typeof x === 'string'),
          }
        : {}),
    },
    fd,
    'Saved the planned task.',
  );
}

export async function selectPlanTaskAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  version: number,
  key: string,
  selected: boolean,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  return patchTask(
    tenantId,
    objectiveId,
    draftId,
    version,
    { key, selected },
    fd,
    selected ? 'Included in the plan.' : 'Left out of the plan.',
  );
}

export async function applyPlanAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(PlanDraft, `/v1/plan-drafts/${encodeURIComponent(draftId)}/apply`, {
    method: 'POST',
    tenantId,
    ifMatch: version,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, objectiveId));
  if (!r.ok)
    return r.status === 412
      ? { error: STALE, nextKey: randomUUID() }
      : { ...fromProblem(r.problem, {}), nextKey: randomUUID() };
  revalidatePath(`/t/${tenantId}/p/${r.data.projectId}`);
  const n = r.data.tasks.filter((t) => t.createdTaskId).length;
  return { done: `Created ${n} proposed ${n === 1 ? 'task' : 'tasks'} in ${r.data.projectName}.` };
}

/**
 * "Authorize execution" of an applied plan (ADR-0062): for each included task, the employee,
 * the repository when needed and the version that was reviewed. Tasks that wait for nothing
 * start now; the others are authorized to start once their dependencies are accepted.
 */
export async function launchPlanAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  tasks: { id: string; title: string }[],
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const days = Number(text(fd, 'expiresInDays'));
  const expiresAt =
    Number.isFinite(days) && days > 0
      ? new Date(Date.now() + days * 86_400_000).toISOString()
      : undefined;
  const items = tasks
    .filter((t) => text(fd, `include:${t.id}`) === 'true')
    .map((t) => {
      const repositoryId = text(fd, `repo:${t.id}`);
      return {
        taskId: t.id,
        agentId: text(fd, `agent:${t.id}`),
        expectedVersion: Number(text(fd, `version:${t.id}`)),
        ...(repositoryId ? { repositoryId } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        // ADR-0128: one repair of a failing final test, now or when the task's dependencies clear.
        ...(text(fd, `testRepair:${t.id}`) === 'true' ? { testRepair: true } : {}),
        // ADR-0174: publish only if the final tests pass, now or when its dependencies clear.
        ...(text(fd, `publishOnlyIfGreen:${t.id}`) === 'true' ? { publishOnlyIfGreen: true } : {}),
        // ADR-0185: the run must change its repository, now or when its dependencies clear.
        ...(text(fd, `repositoryChangeRequired:${t.id}`) === 'true'
          ? { repositoryChangeRequired: true }
          : {}),
        // ADR-0133, ADR-0139: start from the tested revision previewed for this row's employee
        // and repository; only the check id is sent and the API resolves and re-checks it.
        ...(UUID.test(text(fd, `baseline:${t.id}`))
          ? { baselineCheckId: text(fd, `baseline:${t.id}`) }
          : {}),
      };
    });
  if (items.length === 0)
    return { error: 'Include at least one task.', values: values(fd), nextKey: randomUUID() };
  const r = await api(
    PlanDraftLaunchResult,
    `/v1/plan-drafts/${encodeURIComponent(draftId)}/launch`,
    {
      method: 'POST',
      body: { items },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  revalidatePath(page(tenantId, objectiveId));
  if (!r.ok)
    return r.status === 412
      ? {
          error:
            'A task changed since you opened this. The page now shows the current tasks; review them and authorize again. Nothing was started.',
          nextKey: randomUUID(),
        }
      : { ...fromProblem(r.problem, values(fd)), nextKey: randomUUID() };
  const title = new Map(tasks.map((t) => [t.id, t.title]));
  const n = (o: string) => r.data.items.filter((i) => i.outcome === o).length;
  const parts = [
    n('started') && `Started ${n('started')} ${n('started') === 1 ? 'task' : 'tasks'}.`,
    n('authorized') &&
      `${n('authorized')} ${n('authorized') === 1 ? 'task starts' : 'tasks start'} when the work ${n('authorized') === 1 ? 'it waits' : 'they wait'} for is accepted.`,
    n('already_launched') &&
      `${n('already_launched')} ${n('already_launched') === 1 ? 'was' : 'were'} already launched.`,
  ].filter(Boolean);
  // ADR-0174: the publish gate recorded on the runs and authorizations this launch made.
  const gated = r.data.items.filter((i) => i.publishOnlyIfGreen === true).length;
  if (gated)
    parts.push(`${gated} ${gated === 1 ? 'publishes' : 'publish'} only if the final tests pass.`);
  // ADR-0185: the "repository change required" choice recorded on each started or authorized row.
  const changing = r.data.items.filter((i) => i.repositoryChangeRequired === true);
  if (changing.length)
    parts.push(
      `Must change the repository: ${changing.map((i) => title.get(i.taskId) ?? i.taskId).join(', ')}.`,
    );
  const refused = r.data.items.filter((i) => i.outcome === 'refused');
  if (refused.length)
    return {
      error: [
        ...parts,
        `Not launched: ${refused
          .map(
            (i) =>
              `${title.get(i.taskId) ?? i.taskId} — ${i.reasons.map((x) => x.message).join(' ')}`,
          )
          .join('; ')}`,
      ].join(' '),
      nextKey: randomUUID(),
    };
  return { done: parts.join(' ') || 'Nothing to launch.', nextKey: randomUUID() };
}

/** ADR-0091: withdraw a plan still being drafted or generated, before it spends more. */
export async function cancelPlanAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(PlanDraft, `/v1/plan-drafts/${encodeURIComponent(draftId)}/cancel`, {
    method: 'POST',
    body: {},
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, objectiveId));
  if (!r.ok)
    return r.status === 412
      ? { error: STALE, values: values(fd) }
      : fromProblem(r.problem, values(fd));
  return {
    done: r.data.cancellation?.afterCall
      ? 'Generation cancelled. A model call had already been authorized; its charge is kept and its answer will not become tasks.'
      : 'Generation cancelled before any model call. Nothing was spent.',
  };
}

/**
 * ADR-0114: "Use agreed successor": the chosen tasks of a ready plan map to the agreed
 * requirement that replaced a superseded one they were drafted against. The API rechecks that
 * the successor is still the agreed replacement in the plan's project.
 */
export async function remapToSuccessorAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  version: number,
  predecessorId: string,
  successorId: string,
  successorKey: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const taskKeys = fd.getAll('taskKeys').filter((x): x is string => typeof x === 'string');
  if (taskKeys.length === 0)
    return {
      error: 'Choose at least one task to move to the successor.',
      fieldErrors: { taskKeys: 'Choose at least one task.' },
    };
  const r = await api(
    PlanDraft,
    `/v1/plan-drafts/${encodeURIComponent(draftId)}/successor-remaps`,
    {
      method: 'POST',
      body: { predecessorId, successorId, taskKeys },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  revalidatePath(page(tenantId, objectiveId));
  if (!r.ok)
    return r.status === 412
      ? { error: STALE, values: values(fd) }
      : fromProblem(r.problem, values(fd));
  return {
    done: `${taskKeys.length === 1 ? 'The task now maps' : `${taskKeys.length} tasks now map`} to ${successorKey}.`,
  };
}

/**
 * ADR-0139: "Hand off plan review": the ready plan's queue item moves to the chosen teammate.
 * Bound to the draft version and the assignment revision shown; the API rechecks who may hand
 * it off and whether the teammate may apply plans. Authorship and apply permission are unchanged.
 */
export async function handOffPlanReviewAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  version: number,
  revision: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const assigneeId = text(fd, 'assigneeId');
  if (!UUID.test(assigneeId))
    return { error: 'Choose a teammate.', fieldErrors: { assigneeId: 'Choose a teammate.' } };
  // ADR-0148: the optional "What needs review?" note, plain text.
  const note = text(fd, 'note').trim();
  if (note.length > PLAN_REVIEW_NOTE_MAX)
    return {
      error: `Keep the note to ${PLAN_REVIEW_NOTE_MAX} characters.`,
      fieldErrors: { note: `At most ${PLAN_REVIEW_NOTE_MAX} characters.` },
      values: values(fd),
    };
  const r = await api(
    PlanReview,
    `/v1/plan-drafts/${encodeURIComponent(draftId)}/review-handoffs`,
    {
      method: 'POST',
      body: { assigneeId, expectedRevision: revision, ...(note ? { note } : {}) },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  revalidatePath(page(tenantId, objectiveId));
  revalidatePath(`/t/${tenantId}`);
  if (!r.ok)
    return r.status === 412
      ? {
          error:
            'This plan changed or was handed off since you opened it. The page now shows who it waits for; try again.',
          values: values(fd),
        }
      : fromProblem(r.problem, values(fd));
  return {
    done: `Handed the review to ${r.data.recipient?.displayName ?? 'your teammate'}. It is in their queue now.`,
  };
}

/**
 * ADR-0153: "Answer and return": the teammate holding a handoff with a question answers it, and
 * the plan returns to the reviewer it came from in the same transaction. Bound to the draft
 * version reviewed and the assignment shown; `choose` is set when that reviewer can no longer
 * apply plans, so the form names the teammate who receives it. The answer is plain text.
 */
export async function answerPlanReviewAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  version: number,
  assignmentId: string,
  revision: number,
  choose: boolean,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const answer = text(fd, 'answer').trim();
  if (!answer)
    return {
      error: 'Write your answer.',
      fieldErrors: { answer: 'Write your answer.' },
      values: values(fd),
    };
  if (answer.length > PLAN_REVIEW_ANSWER_MAX)
    return {
      error: `Keep the answer to ${PLAN_REVIEW_ANSWER_MAX} characters.`,
      fieldErrors: { answer: `At most ${PLAN_REVIEW_ANSWER_MAX} characters.` },
      values: values(fd),
    };
  const assigneeId = choose ? text(fd, 'assigneeId') : '';
  if (choose && !UUID.test(assigneeId))
    return {
      error: 'Choose who receives the plan.',
      fieldErrors: { assigneeId: 'Choose a teammate.' },
      values: values(fd),
    };
  const r = await api(PlanReview, `/v1/plan-drafts/${encodeURIComponent(draftId)}/review-answers`, {
    method: 'POST',
    body: {
      assignmentId,
      expectedRevision: revision,
      answer,
      ...(choose ? { assigneeId } : {}),
    },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, objectiveId));
  revalidatePath(`/t/${tenantId}`);
  if (!r.ok)
    return r.status === 412
      ? {
          error:
            'This plan changed or was handed off since you opened it. Nothing was recorded; the page now shows the current plan and who it waits for. Review it and answer again.',
          values: values(fd),
        }
      : fromProblem(r.problem, values(fd));
  return {
    done: `Answer saved. The plan is back with ${r.data.recipient?.displayName ?? 'your teammate'}.`,
  };
}

/**
 * ADR-0148: "Review objective changes": the ready plan, with its edits, serves the objective
 * revision compared. Bound to the draft version and both objective versions shown; a plan edited
 * elsewhere or an objective changed again since is refused (412) and nothing is confirmed.
 */
export async function confirmObjectiveAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  version: number,
  fromObjectiveVersion: number,
  toObjectiveVersion: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    PlanDraft,
    `/v1/plan-drafts/${encodeURIComponent(draftId)}/objective-confirmations`,
    {
      method: 'POST',
      body: { fromObjectiveVersion, toObjectiveVersion },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  revalidatePath(page(tenantId, objectiveId));
  revalidatePath(`/t/${tenantId}`);
  if (!r.ok)
    return r.status === 412
      ? {
          error: `${r.problem.detail} The page now shows the current plan and objective.`,
          values: values(fd),
        }
      : fromProblem(r.problem, values(fd));
  return {
    done: `The plan now serves objective v${r.data.servesObjectiveVersion}; your edits were kept. Apply it when ready.`,
  };
}
