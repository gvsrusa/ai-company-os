'use server';

import { randomUUID } from 'node:crypto';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { Agent, AgentRun, ExecutionPolicy, ModelEndpoint, Task } from '@aicos/contracts';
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

export async function savePolicyAction(
  tenantId: string,
  companyId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    allowedTools: strings(fd, 'allowedTools'),
    allowedModelRoutes: text(fd, 'allowedModelRoutes')
      .split(/[\s,]+/)
      .filter(Boolean),
    maxSteps: int(fd, 'maxSteps'),
    maxToolCalls: int(fd, 'maxToolCalls'),
    maxTotalTokens: int(fd, 'maxTotalTokens'),
    maxDurationSeconds: int(fd, 'maxDurationSeconds'),
    maxCostMicros: int(fd, 'maxCostMicros'),
    routing: text(fd, 'routing'),
    sandboxNetwork: 'none',
  };
  const r = await api(
    ExecutionPolicy,
    `/v1/companies/${encodeURIComponent(companyId)}/execution-policy`,
    { method: 'PUT', body, tenantId, ifMatch: version, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/c/${companyId}/agents`);
  return {
    done: `Policy saved (version ${r.data.version}). New runs use it; running ones keep their limits.`,
  };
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

export async function startRunAction(
  tenantId: string,
  taskId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(AgentRun, `/v1/tasks/${encodeURIComponent(taskId)}/runs`, {
    method: 'POST',
    body: { agentId: text(fd, 'agentId') },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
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
