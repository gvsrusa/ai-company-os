'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import {
  Agent,
  AgentRun,
  ExecutionPolicy,
  ModelEndpointList,
  ProjectSpendLimit,
  Task,
  TaskCreate,
  TaskDetail,
  TaskTransitionResult,
} from '@aicos/contracts';
// Relative imports: the unit tests load this module without the web app's `@/` alias.
import { api } from '../server/api';
import { fromProblem, text, type FormState } from '../server/forms';
import { plainMessage } from '../components/messages';
import { limitUsedUp, paidRoutes } from '../components/map/format';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * "Give <agent> a task" on the map (ADR-0216): the three existing steps a person takes on the
 * task pages, in order, each one checked by the API as if it were made there:
 *   1. create the task in the project (POST /v1/projects/{id}/tasks, `task.write`),
 *   2. make it ready (POST /v1/tasks/{id}/transitions to `ready`, `task.review`, If-Match),
 *   3. start a run with the agent (POST /v1/tasks/{id}/runs, `run.start`, every start check).
 * Each step is idempotent on its own key, derived from the form's key, and the task's state is
 * read again before step 2, so a retry after a partial failure continues the same task instead
 * of creating another. A step that fails leaves the earlier ones in place (a proposed or ready
 * task is a normal state) and the person is told exactly what exists.
 */
export async function giveTaskAction(
  tenantId: string,
  projectId: string,
  agentId: string,
  agentName: string,
  /** The map URL up to `node=` (`/t/<tenant>/map?…&node=`). */
  mapPrefix: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    title: text(fd, 'title'),
    description: text(fd, 'description'),
    acceptanceCriteria: text(fd, 'acceptanceCriteria'),
  };
  const key = text(fd, 'idempotencyKey');
  // The bound ids came from the server render; refuse anything else rather than trusting them.
  if (
    ![tenantId, projectId, agentId].every((x) => UUID.test(x)) ||
    !mapPrefix.startsWith(`/t/${tenantId}/map?`) ||
    !mapPrefix.endsWith('node=')
  )
    return { error: 'This form is out of date. Reload the page and try again.', values };
  const parsed = TaskCreate.safeParse({
    title: values.title,
    description: values.description,
    acceptanceCriteria: values.acceptanceCriteria
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean),
  });
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const i of parsed.error.issues) {
      const f = String(i.path[0] ?? '');
      if (!(f in values)) continue;
      // One line of the criteria list is named by its number; the list itself counts lines.
      fieldErrors[f] ??=
        f === 'acceptanceCriteria' && typeof i.path[1] === 'number'
          ? `Line ${i.path[1] + 1}: ${plainMessage(i.message)}`
          : f === 'acceptanceCriteria' && i.code === 'too_big'
            ? 'Use at most 20 lines.'
            : plainMessage(i.message);
    }
    return { error: 'Fix the highlighted fields and try again.', fieldErrors, values };
  }
  const T = { tenantId, canWriteCookies: true } as const;

  // 0. Refuse before creating anything when the run start would refuse for the spend limit, so a
  // used-up month leaves no orphan task (the API still decides at step 3).
  const spent = await spendRefusal(tenantId, projectId, agentId, agentName);
  if (spent) return { error: spent, values };

  // 1. Create (a replay of the same key returns the task created the first time).
  const created = await api(Task, `/v1/projects/${encodeURIComponent(projectId)}/tasks`, {
    ...T,
    method: 'POST',
    body: parsed.data,
    idempotencyKey: key,
  });
  if (!created.ok) return fromProblem(created.problem, values);
  const id = created.data.id;
  const here = `${mapPrefix}task:${id}`;
  revalidatePath(`/t/${tenantId}/map`);
  // A partial failure keeps the key: submitting again continues this task.
  const partial = (done: string, why: string): FormState => ({
    error: `${done} ${why}`,
    fix: { href: here, label: `Open "${created.data.title}" on the map` },
    nextKey: key,
    values,
  });

  // 2. Make it ready, from its current state and version (a retry may find it ready already).
  const now = await api(TaskDetail, `/v1/tasks/${encodeURIComponent(id)}`, T);
  if (!now.ok)
    return partial('The task was created, but it could not be read again:', now.problem.detail);
  // A run already started for this task (an earlier submission got that far): nothing to redo.
  const started = now.data.runs.some((r) => r.agentId === agentId);
  if (started) {
    redirect(here);
  }
  if (now.data.task.state === 'proposed') {
    const ready = await api(
      TaskTransitionResult,
      `/v1/tasks/${encodeURIComponent(id)}/transitions`,
      {
        ...T,
        method: 'POST',
        body: { to: 'ready', reason: `Given to ${agentName} from the map.` },
        ifMatch: now.data.task.version,
      },
    );
    if (!ready.ok)
      return partial(
        'The task was created and is still proposed; it was not made ready:',
        fromProblem(ready.problem, {}).error ?? ready.problem.detail,
      );
  } else if (now.data.task.state !== 'ready') {
    return partial(
      `The task exists but is ${now.data.task.state.replace(/_/g, ' ')}, so no run was started.`,
      'Open it to see why.',
    );
  }

  // 3. Start the run; the API makes every start check (policy, model, spend limit, admission).
  const run = await api(AgentRun, `/v1/tasks/${encodeURIComponent(id)}/runs`, {
    ...T,
    method: 'POST',
    body: { agentId },
    idempotencyKey: `${key}:start`,
  });
  if (!run.ok)
    return partial(
      `The task was created and is ready, but ${agentName}'s run did not start:`,
      fromProblem(run.problem, {}).error ?? run.problem.detail,
    );
  revalidatePath(`/t/${tenantId}/map`);
  redirect(here);
}

/**
 * The run start's spend-limit refusal, checked ahead (ADR-0216): the project's monthly limit is
 * used up and the agent has a policy-allowed model that costs money. Null when it does not apply
 * or cannot be read (members may not read the limit; the run start then decides).
 */
async function spendRefusal(
  tenantId: string,
  projectId: string,
  agentId: string,
  agentName: string,
): Promise<string | null> {
  const T = { tenantId };
  const spend = await api(
    ProjectSpendLimit,
    `/v1/projects/${encodeURIComponent(projectId)}/spend-limit`,
    T,
  );
  if (!spend.ok || !limitUsedUp(spend.data)) return null;
  const c = encodeURIComponent(spend.data.companyId);
  const [agent, policy, endpoints] = await Promise.all([
    api(Agent, `/v1/agents/${encodeURIComponent(agentId)}`, T),
    api(ExecutionPolicy, `/v1/companies/${c}/execution-policy`, T),
    api(ModelEndpointList, `/v1/companies/${c}/model-endpoints`, T),
  ]);
  if (!agent.ok || !policy.ok) return null;
  const routes = agent.data.modelRoutes.filter((r) => policy.data.allowedModelRoutes.includes(r));
  const paid = endpoints.ok
    ? paidRoutes(routes, endpoints.data.items)
    : routes.filter((r) => r.startsWith('openai-compatible:'));
  return paid.length
    ? `No task was created: this project's monthly spend limit is used up, so ${agentName}'s run on ${paid.join(', ')} would be refused. An owner or admin can raise the limit on the Usage page.`
    : null;
}
