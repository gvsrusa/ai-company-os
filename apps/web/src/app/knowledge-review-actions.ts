'use server';

import { revalidatePath } from 'next/cache';
import type { z } from 'zod';
import {
  KnowledgeAcceptedWorkReviewResult,
  type KnowledgeAcceptedWorkCorrectionRef,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

type CorrectionRef = z.infer<typeof KnowledgeAcceptedWorkCorrectionRef>;

const CHANGED =
  'This knowledge was corrected again since you opened the page. The list now shows the current correction; review it again.';
const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

/** What the response says to the person: their decision, or the teammate's that came first. */
function outcome(r: z.infer<typeof KnowledgeAcceptedWorkReviewResult>): FormState {
  if (!r.created)
    return {
      error:
        'A teammate already recorded a decision for this correction. The list shows it; nothing was changed.',
    };
  return {
    done:
      r.review.outcome === 'follow_up'
        ? `Created “${r.review.followUp?.title ?? 'the follow-up task'}” in the backlog.`
        : 'Recorded: reviewed, no change needed.',
  };
}

async function submit(
  tenantId: string,
  knowledgeId: string,
  body: Record<string, unknown>,
  values: Record<string, string>,
): Promise<FormState> {
  const r = await api(
    KnowledgeAcceptedWorkReviewResult,
    `/v1/knowledge/${encodeURIComponent(knowledgeId)}/accepted-work/reviews`,
    { method: 'POST', body, tenantId, canWriteCookies: true },
  );
  revalidatePath(`/t/${tenantId}/c`, 'layout');
  if (!r.ok)
    return r.problem.code === 'knowledge_correction_changed'
      ? { error: CHANGED, values }
      : fromProblem(r.problem, values);
  return outcome(r.data);
}

/**
 * ADR-0176: "Reviewed — no change needed" on one accepted-work row, bound to the acceptance and
 * the correction the row showed. The API rechecks both; a teammate's earlier decision wins.
 */
export async function reviewNoChangeAction(
  tenantId: string,
  knowledgeId: string,
  transitionId: string,
  correction: CorrectionRef,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { reason: text(fd, 'reason') };
  if (!values.reason.trim())
    return {
      error: 'Say why no change is needed.',
      fieldErrors: { reason: 'Enter a reason.' },
      values,
    };
  return submit(
    tenantId,
    knowledgeId,
    { outcome: 'no_change', transitionId, correction, reason: values.reason },
    values,
  );
}

/**
 * ADR-0176: "Create follow-up task" on one accepted-work row: a new backlog task in the accepted
 * task's project with only the title and criteria the person wrote, created with its decision.
 */
export async function reviewFollowUpAction(
  tenantId: string,
  knowledgeId: string,
  transitionId: string,
  correction: CorrectionRef,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { title: text(fd, 'title'), acceptanceCriteria: text(fd, 'acceptanceCriteria') };
  const criteria = lines(values.acceptanceCriteria);
  if (!values.title.trim() || criteria.length === 0)
    return {
      error: 'Give the follow-up task a title and at least one acceptance criterion.',
      fieldErrors: {
        ...(values.title.trim() ? {} : { title: 'Enter a title.' }),
        ...(criteria.length ? {} : { acceptanceCriteria: 'Enter at least one criterion.' }),
      },
      values,
    };
  return submit(
    tenantId,
    knowledgeId,
    {
      outcome: 'follow_up',
      transitionId,
      correction,
      title: values.title,
      acceptanceCriteria: criteria,
    },
    values,
  );
}
