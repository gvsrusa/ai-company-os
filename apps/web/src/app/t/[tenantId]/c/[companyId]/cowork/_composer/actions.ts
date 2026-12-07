'use server';

import { randomUUID } from 'node:crypto';
import { redirect, unstable_rethrow } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { PlanDraft } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { readComposer } from './compose';

/** The composer's result: a form state, plus `stale` when the reviewed bounds must be read again. */
export type ComposerState = FormState & { stale?: boolean };

/**
 * ADR-0217: "Draft plan" from the Cowork composer. Sends the founder's prompt with the preview
 * basis they reviewed; the API checks the caller, the selection and every reviewed value again in
 * the transaction that creates the draft and its dispatch. A changed basis (412) or a missing one
 * (428) drafts nothing and spends nothing: the composer reads the bounds again. On success the
 * draft opens on its objective, where review → apply → a separately authorized launch follow.
 */
export async function composePlanAction(
  tenantId: string,
  companyId: string,
  _p: ComposerState,
  fd: FormData,
): Promise<ComposerState> {
  const read = readComposer(fd);
  if (!read.ok)
    return {
      error: read.error,
      fieldErrors: read.fieldErrors,
      values: read.values,
      nextKey: randomUUID(),
      stale: true,
    };
  const values = {
    prompt: text(fd, 'prompt'),
    projectId: read.body.projectId,
    agentId: read.body.agentId,
  };
  let r;
  try {
    r = await api(PlanDraft, `/v1/objectives/${encodeURIComponent(read.objectiveId)}/plan-drafts`, {
      method: 'POST',
      body: read.body,
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    });
  } catch (e) {
    unstable_rethrow(e); // a sign-in redirect still happens
    // No answer (a lost acknowledgement): the draft may exist. Keep the same idempotency key, so
    // submitting again returns that draft instead of drafting and spending a second time.
    return {
      error:
        'No answer came back, so the plan may already be drafting. Submit again: the same request is sent, and at most one plan is drafted.',
      values,
    };
  }
  if (!r.ok) {
    if (r.status === 412 || r.status === 428)
      return {
        // The API says what changed; the bounds shown are read again for the person to review.
        error: `${r.problem.detail} The bounds below now show what is true; review them and draft again.`,
        values,
        nextKey: randomUUID(),
        stale: true,
      };
    return { ...fromProblem(r.problem, values), nextKey: randomUUID(), stale: true };
  }
  revalidatePath(`/t/${tenantId}/c/${companyId}/cowork`);
  revalidatePath(`/t/${tenantId}/o/${read.objectiveId}`);
  redirect(`/t/${tenantId}/o/${read.objectiveId}?draft=${encodeURIComponent(r.data.id)}`);
}
