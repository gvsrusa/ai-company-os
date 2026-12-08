'use server';

import { z } from 'zod';
import { ArtifactDerivative, ArtifactDerivativeQuery } from '@aicos/contracts';
import { api } from '@/server/api';

/**
 * Cowork 22b (ADR-0233): "Render safe view" beside a criterion. The API resolves and reauthorizes
 * the criterion selection again; this only forwards it. Rendering records a derivative, never an
 * acceptance.
 */
export type RenderDerivativeState =
  | { status: 'idle' }
  | { status: 'done'; state: z.infer<typeof ArtifactDerivative>['state'] }
  | { status: 'error'; message: string };

const Id = z.uuid();

export async function renderDerivativeAction(
  _prev: RenderDerivativeState,
  form: FormData,
): Promise<RenderDerivativeState> {
  const tenantId = String(form.get('tenantId') ?? '');
  const taskId = String(form.get('taskId') ?? '');
  const raw = Object.fromEntries(
    ['position', 'criterion', 'taskVersion', 'transitionId', 'evidenceId'].flatMap((k) => {
      const v = form.get(k);
      return typeof v === 'string' && v !== '' ? [[k, v]] : [];
    }),
  );
  const q = ArtifactDerivativeQuery.safeParse(raw);
  if (!Id.safeParse(tenantId).success || !Id.safeParse(taskId).success || !q.success)
    return { status: 'error', message: 'This criterion selection is not valid. Reload the task.' };
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(q.data)) if (v !== undefined) s.set(k, String(v));
  const r = await api(
    ArtifactDerivative,
    `/v1/tasks/${encodeURIComponent(taskId)}/artifact-derivatives?${s}`,
    { method: 'POST', tenantId, canWriteCookies: true },
  );
  if (r.ok) return { status: 'done', state: r.data.state };
  return {
    status: 'error',
    message:
      r.status === 403
        ? 'Only reviewers can render a safe view. You can still read one that exists.'
        : r.status === 404
          ? 'This evidence is no longer available for this criterion.'
          : (r.problem.detail ?? 'The safe view could not be rendered.'),
  };
}
