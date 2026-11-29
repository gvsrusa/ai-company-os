'use server';

import { randomUUID } from 'node:crypto';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import {
  Agent,
  AgentRun,
  ModelEndpoint,
  RunIntent,
  RunAbandonment,
  RunPreview,
  Task,
  TaskTransitionResult,
} from '@aicos/contracts';
import type { z } from 'zod';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

const values = (fd: FormData) => {
  const v: Record<string, string> = {};
  for (const [k, val] of fd.entries())
    if (typeof val === 'string' && !k.startsWith('$') && k !== 'idempotencyKey') v[k] = val;
  return v;
};
const strings = (fd: FormData, k: string) =>
  fd.getAll(k).filter((v): v is string => typeof v === 'string');
const int = (fd: FormData, k: string) => Number.parseInt(text(fd, k), 10);

export async function createAgentAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    slug: text(fd, 'slug').trim(),
    name: text(fd, 'name'),
    roleTitle: text(fd, 'roleTitle'),
    instructions: text(fd, 'instructions'),
    allowedTools: strings(fd, 'allowedTools'),
    designRole: text(fd, 'designRole') || 'none',
    // Absent when pools are disabled on the server: the platform worker (the API default).
    ...(fd.has('workerPoolId') ? { workerPoolId: text(fd, 'workerPoolId') || null } : {}),
    // Preferred first; fallbacks follow in the order given (RUN-008).
    modelRoutes: [
      text(fd, 'modelRoute'),
      ...text(fd, 'fallbackRoutes')
        .split(/[\s,]+/)
        .filter(Boolean),
    ],
  };
  const r = await api(Agent, `/v1/companies/${encodeURIComponent(companyId)}/agents`, {
    method: 'POST',
    body,
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/c/${companyId}/agents`);
  return { nextKey: randomUUID(), done: `Added ${r.data.name}.` };
}

export async function createEndpointAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    alias: text(fd, 'alias').trim(),
    baseUrl: text(fd, 'baseUrl').trim(),
    credentialRef: text(fd, 'credentialRef').trim() || null,
    pricePer1kPromptMicros: int(fd, 'pricePer1kPromptMicros'),
    pricePer1kCompletionMicros: int(fd, 'pricePer1kCompletionMicros'),
    storeCompletions: fd.get('storeCompletions') === 'true',
  };
  const r = await api(
    ModelEndpoint,
    `/v1/companies/${encodeURIComponent(companyId)}/model-endpoints`,
    {
      method: 'POST',
      body,
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/c/${companyId}/agents`);
  return {
    nextKey: randomUUID(),
    done: `Added endpoint ${r.data.alias}. Use routes like ${r.data.routePrefix}<model>.`,
  };
}

export async function createTaskAction(
  tenantId: string,
  projectId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    title: text(fd, 'title'),
    description: text(fd, 'description'),
    acceptanceCriteria: text(fd, 'acceptanceCriteria')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean),
    repositoryId: text(fd, 'repositoryId') || null,
    designBriefId: text(fd, 'designBriefId') || null,
    reviewerUserId: text(fd, 'reviewerUserId') || null,
  };
  const r = await api(Task, `/v1/projects/${encodeURIComponent(projectId)}/tasks`, {
    method: 'POST',
    body,
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  redirect(`/t/${tenantId}/task/${r.data.id}`);
}

/**
 * Run readiness for the Start a run dialog (RUN-013): what a start with this employee would get
 * and what would stop it. Read-only; the start itself re-checks everything.
 */
export async function previewRunAction(
  tenantId: string,
  taskId: string,
  agentId: string,
  /** ADR-0161: preview a start from this attempt's files. */
  fromRunId?: string,
): Promise<{ ok: true; preview: z.infer<typeof RunPreview> } | { ok: false; error: string }> {
  const from = fromRunId ? `&fromRunId=${encodeURIComponent(fromRunId)}` : '';
  const r = await api(
    RunPreview,
    `/v1/tasks/${encodeURIComponent(taskId)}/run-preview?agentId=${encodeURIComponent(agentId)}${from}`,
    { tenantId, canWriteCookies: true },
  );
  if (r.ok) return { ok: true, preview: r.data };
  return { ok: false, error: fromProblem(r.problem, {}).error ?? 'The check could not be made.' };
}

export async function startRunAction(
  tenantId: string,
  taskId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(AgentRun, `/v1/tasks/${encodeURIComponent(taskId)}/runs`, {
    method: 'POST',
    body: {
      agentId: text(fd, 'agentId'),
      // ADR-0114: the repository the task was shown with; a changed one is refused (412).
      ...(fd.has('expectedRepositoryId')
        ? { expectedRepositoryId: text(fd, 'expectedRepositoryId') || null }
        : {}),
      // ADR-0122: one repair of a failing final test, chosen at start and pinned on the run.
      ...(fd.get('testRepair') === 'true' ? { testRepair: true } : {}),
      // ADR-0169: publish only if the final tests pass, chosen at start and pinned on the run.
      ...(fd.get('publishOnlyIfGreen') === 'true' ? { publishOnlyIfGreen: true } : {}),
      // ADR-0161: start from an attempt's files exactly as shown (terminal event and manifest).
      ...(fd.has('startFromRunId')
        ? {
            startFrom: {
              runId: text(fd, 'startFromRunId'),
              terminalSeq: Number(text(fd, 'startFromSeq')),
              manifestDigest: text(fd, 'startFromDigest'),
            },
          }
        : {}),
    },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) {
    if (r.status === 412) revalidatePath(`/t/${tenantId}/task/${taskId}`);
    return fromProblem(r.problem, values(fd));
  }
  redirect(`/t/${tenantId}/run/${r.data.id}`);
}

export async function cancelRunAction(
  tenantId: string,
  runId: string,
  _p: FormState,
): Promise<FormState> {
  const r = await api(AgentRun, `/v1/agent-runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
    body: {},
    tenantId,
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}/run/${runId}`);
  return { done: 'Cancellation requested. The run stops at its next safe point.' };
}

/**
 * Closes a fenced run whose outcome is unknown (ADR-0097). The confirmation carries the run and
 * the outcome-check revision the owner reviewed; the API refuses it if either moved.
 */
export async function abandonRunAction(
  tenantId: string,
  runId: string,
  checkRevision: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const v = values(fd);
  const r = await api(RunAbandonment, `/v1/agent-runs/${encodeURIComponent(runId)}/abandon`, {
    method: 'POST',
    body: { runId, checkRevision, reason: text(fd, 'reason').trim() },
    tenantId,
    canWriteCookies: true,
  });
  if (!r.ok) {
    revalidatePath(`/t/${tenantId}/run/${runId}`);
    return fromProblem(r.problem, v);
  }
  revalidatePath(`/t/${tenantId}/run/${runId}`);
  return { done: 'Run closed. Its outcome stays unknown; retry the task to start a new run.' };
}

/**
 * Rework with feedback (ADR-0056): the note, the run being sent back and the evidence cited go
 * to the task's next run as reviewer feedback.
 */
export async function reworkTaskAction(
  tenantId: string,
  taskId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const reviewedRunId = text(fd, 'reviewedRunId');
  // ADR-0074: "<pull request id>:<head sha the reviewer saw>", or empty for the default branch.
  const [pullRequestId, headSha] = text(fd, 'continueFrom').split(':');
  const body = {
    to: 'ready',
    reason: text(fd, 'reason'),
    ...(reviewedRunId ? { reviewedRunId } : {}),
    evidenceIds: strings(fd, 'evidenceIds'),
    ...(pullRequestId && headSha ? { continueFrom: { pullRequestId, headSha } } : {}),
  };
  const r = await api(TaskTransitionResult, `/v1/tasks/${encodeURIComponent(taskId)}/transitions`, {
    method: 'POST',
    body,
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  if (!r.ok) return fromProblem(r.problem, values(fd));
  return {
    done:
      pullRequestId && headSha
        ? 'Sent back for rework. The next run continues from the pull request you reviewed, with your note and the evidence you cited.'
        : 'Sent back for rework. The next run gets your note and the evidence you cited.',
  };
}

/** Authorize one run in advance, started when the task's dependencies clear (ADR-0056). */
export async function setRunIntentAction(
  tenantId: string,
  taskId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  // ADR-0170: an attempt was picked but is not resolved (still checking, or refused): never
  // authorize a clean start in its place.
  if (fd.has('startFromUnresolved'))
    return {
      error:
        'The attempt you chose cannot be used. Choose another attempt or select “Start clean instead”. Nothing was authorized.',
      values: values(fd),
    };
  const days = int(fd, 'expiresInDays');
  const expiresAt = new Date(
    Date.now() + (Number.isFinite(days) ? days : 0) * 86_400_000,
  ).toISOString();
  const r = await api(RunIntent, `/v1/tasks/${encodeURIComponent(taskId)}/run-intent`, {
    method: 'PUT',
    body: {
      agentId: text(fd, 'agentId'),
      expiresAt,
      // ADR-0128: the one-repair choice, pinned on the intent and the run it starts.
      ...(fd.get('testRepair') === 'true' ? { testRepair: true } : {}),
      // ADR-0174: the publish gate, an immutable term of the intent and the run it starts.
      ...(fd.get('publishOnlyIfGreen') === 'true' ? { publishOnlyIfGreen: true } : {}),
      // ADR-0174: the pending authorization the form replaced, as shown (empty: none).
      ...(fd.has('replacesIntentId')
        ? { replacesIntentId: text(fd, 'replacesIntentId') || null }
        : {}),
      // ADR-0170: the earlier attempt's files, exactly as shown.
      ...(fd.has('startFromRunId')
        ? {
            startFrom: {
              runId: text(fd, 'startFromRunId'),
              terminalSeq: Number(text(fd, 'startFromSeq')),
              manifestDigest: text(fd, 'startFromDigest'),
            },
          }
        : {}),
    },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  if (!r.ok) return fromProblem(r.problem, values(fd));
  return {
    done: `${r.data.agentName} starts as soon as the dependencies clear, if nothing changes first.${r.data.testRepair ? ' The run may repair one failing final test.' : ''}${r.data.publishOnlyIfGreen ? ' It publishes only if the final tests pass.' : ''}${r.data.startFrom ? ` It starts from run ${r.data.startFrom.runId.slice(0, 8)}’s files at ${r.data.startFrom.baseSha.slice(0, 12)}.` : ''}`,
  };
}

export async function cancelRunIntentAction(
  tenantId: string,
  taskId: string,
  _p: FormState,
): Promise<FormState> {
  const r = await api(RunIntent, `/v1/tasks/${encodeURIComponent(taskId)}/run-intent`, {
    method: 'DELETE',
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: 'Cancelled. No run starts when the dependencies clear.' };
}
