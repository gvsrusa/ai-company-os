'use server';

import { revalidatePath } from 'next/cache';
import { ReviewAnswerRead, ReviewQuestion } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

/**
 * ADR-0163: the reviewer asks a teammate about one cited record (`run:<id>` or `evidence:<id>`).
 * ADR-0168: bound to the review the form was rendered in; a later review refuses it.
 */
export async function askReviewQuestionAction(
  tenantId: string,
  taskId: string,
  reviewTransitionId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const [type, id] = text(fd, 'cited').split(':');
  const body = {
    reviewTransitionId,
    assigneeUserId: text(fd, 'assigneeUserId'),
    question: text(fd, 'question'),
    ...(type === 'run' ? { runId: id } : { evidenceId: id }),
  };
  const r = await api(ReviewQuestion, `/v1/tasks/${encodeURIComponent(taskId)}/review-questions`, {
    method: 'POST',
    body,
    tenantId,
    canWriteCookies: true,
  });
  if (!r.ok)
    return fromProblem(r.problem, {
      assigneeUserId: body.assigneeUserId,
      question: body.question,
      cited: text(fd, 'cited'),
    });
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  return { done: 'Question sent. Their answer will appear beside the evidence.' };
}

/** ADR-0163: the teammate's one answer; it conveys no approval authority. */
export async function answerReviewQuestionAction(
  tenantId: string,
  taskId: string,
  questionId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    ReviewQuestion,
    `/v1/review-questions/${encodeURIComponent(questionId)}/answer`,
    { method: 'POST', body: { answer: text(fd, 'answer') }, tenantId, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, { answer: text(fd, 'answer') });
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  return { done: 'Answer recorded. The reviewer sees it beside the evidence.' };
}

/** ADR-0163: the reviewer withdraws an open question (the teammate became unavailable). */
export async function withdrawReviewQuestionAction(
  tenantId: string,
  taskId: string,
  questionId: string,
): Promise<FormState> {
  const r = await api(
    ReviewQuestion,
    `/v1/review-questions/${encodeURIComponent(questionId)}/withdrawal`,
    { method: 'POST', body: {}, tenantId, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  return { done: 'Question withdrawn.' };
}

/**
 * ADR-0172: "Ask someone else". The reviewer asks a stranded question again of another teammate;
 * the original is withdrawn in the same step and keeps its teammate, text and history. Bound to
 * the review the form was rendered in.
 */
export async function redirectReviewQuestionAction(
  tenantId: string,
  taskId: string,
  questionId: string,
  reviewTransitionId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const assigneeUserId = text(fd, 'assigneeUserId');
  const r = await api(
    ReviewQuestion,
    `/v1/review-questions/${encodeURIComponent(questionId)}/redirection`,
    {
      method: 'POST',
      body: { reviewTransitionId, assigneeUserId },
      tenantId,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, { assigneeUserId });
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  revalidatePath(`/t/${tenantId}`);
  return { done: 'Question asked again. The earlier one stays in the history.' };
}

/**
 * ADR-0178: the teammate asked returns the question to its reviewer with a short reason; the
 * reviewer may then ask someone else. Bound to the review the form was rendered in.
 */
export async function returnReviewQuestionAction(
  tenantId: string,
  taskId: string,
  questionId: string,
  reviewTransitionId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const reason = text(fd, 'reason');
  const r = await api(
    ReviewQuestion,
    `/v1/review-questions/${encodeURIComponent(questionId)}/return`,
    { method: 'POST', body: { reviewTransitionId, reason }, tenantId, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, { reason });
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  revalidatePath(`/t/${tenantId}`);
  return { done: 'Returned to the reviewer. It has left your work.' };
}

/** ADR-0172: the reviewer marks an answer to their question seen, for themselves only. */
export async function markReviewAnswerSeenAction(
  tenantId: string,
  questionId: string,
): Promise<FormState> {
  const r = await api(
    ReviewAnswerRead,
    `/v1/review-questions/${encodeURIComponent(questionId)}/answer-seen`,
    { method: 'POST', body: {}, tenantId, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}`);
  return { done: 'Marked seen.' };
}
