'use server';

import { revalidatePath } from 'next/cache';
import { TaskCoordinator } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

/**
 * ADR-0192: take responsibility for a task (the reader's own id) or hand it off (another
 * member's), compare-and-set on the coordination revision the form was rendered with (0 while
 * unclaimed). Never the task's version: it starts, authorizes and grants nothing.
 */
export async function setTaskCoordinatorAction(
  tenantId: string,
  taskId: string,
  projectId: string,
  revision: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const coordinatorId = text(fd, 'coordinatorId');
  const r = await api(TaskCoordinator, `/v1/tasks/${encodeURIComponent(taskId)}/coordinator`, {
    method: 'PUT',
    body: { coordinatorId },
    tenantId,
    ifMatch: revision,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  revalidatePath(`/t/${tenantId}/p/${projectId}`);
  if (!r.ok && r.problem.code === 'task_coordinator_changed')
    return {
      error:
        r.problem.detail ??
        'Someone changed who is responsible for this task since this page loaded.',
      values: { coordinatorId },
    };
  if (!r.ok) return fromProblem(r.problem, { coordinatorId });
  const c = r.data.coordinator;
  return {
    done: !c
      ? 'Nobody is responsible for this task.'
      : c.you
        ? 'You are responsible for this task.'
        : `${c.name} is now responsible for this task.`,
  };
}
