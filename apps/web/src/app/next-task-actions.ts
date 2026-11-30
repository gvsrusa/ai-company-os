'use server';

import { revalidatePath } from 'next/cache';
import { ProjectNextTask } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

/**
 * ADR-0182: choose (a task id) or clear (empty) the project's Next task, compare-and-set on the
 * version the form was rendered with. Choosing changes no task and starts nothing.
 */
export async function setNextTaskAction(
  tenantId: string,
  projectId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const taskId = text(fd, 'taskId');
  const r = await api(ProjectNextTask, `/v1/projects/${encodeURIComponent(projectId)}/next-task`, {
    method: 'PUT',
    body: { taskId: taskId || null },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`/t/${tenantId}/p/${projectId}`);
  if (!r.ok && r.problem.code === 'precondition_failed')
    return {
      error: 'Someone changed the next task since this page loaded. Reload to see their choice.',
      values: { taskId },
    };
  if (!r.ok) return fromProblem(r.problem, { taskId });
  return {
    done: r.data.task ? `“${r.data.task.title}” is the next task.` : 'The next task is cleared.',
  };
}
