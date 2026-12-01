import { sql, type Kysely } from 'kysely';
import { can } from '@aicos/authz';
import type { Role } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { reviewBasis } from '../common/review-authority.js';

/** ADR-0168: the episode of a review question alert: one per subscription, question and kind. */
export const reviewQuestionEpisode = (
  kind: 'review_question' | 'review_answer' | 'review_returned',
  id: string,
) => `${kind}:${id}`;

/** ADR-0168: the exact question on the authenticated task page (the review questions section). */
export const reviewQuestionPath = (tenantId: string, taskId: string, questionId: string) =>
  `/t/${tenantId}/task/${taskId}#review-question-${questionId}`;

/**
 * ADR-0168: where an "Answer ready" alert still points for its subscriber now, or null once it is
 * obsolete. Read as the subscriber (RLS as them). Current only while: the subscriber's role may
 * review; the question is answered and was asked by them; the task is still in that very review
 * (its latest move into review is the one the question was asked in) with them as its named,
 * eligible reviewer; and the delivery's episode names this question's answer. A withdrawal,
 * reassignment, suspension, end of the review or a later review ends it. Question and answer text
 * are not read.
 */
export async function reviewAnswerAlert(
  db: Kysely<Schema>,
  scope: TenantScope,
  role: Role,
  d: { record_id: string; episode: string },
): Promise<{ path: string; companyName: string } | null> {
  if (!can(role, 'task.review')) return null;
  if (d.episode !== reviewQuestionEpisode('review_answer', d.record_id)) return null;
  return withTenantTx(db, scope, async (trx) => {
    const q = await trx
      .selectFrom('task_review_questions as q')
      .innerJoin('tasks as t', (j) =>
        j.onRef('t.tenant_id', '=', 'q.tenant_id').onRef('t.id', '=', 'q.task_id'),
      )
      .innerJoin('companies as c', (j) =>
        j.onRef('c.tenant_id', '=', 'q.tenant_id').onRef('c.id', '=', 'q.company_id'),
      )
      .select([
        'q.id',
        'q.task_id',
        'q.status',
        'q.reviewer_user_id',
        'q.review_transition_id',
        't.state',
        't.reviewer_user_id as task_reviewer',
        'c.name as company_name',
        reviewBasis('t', scope.userId).as('basis'),
        sql<string | null>`task_review_transition(q.tenant_id, q.task_id)`.as('current'),
      ])
      .where('q.id', '=', d.record_id)
      .executeTakeFirst();
    if (
      !q ||
      q.status !== 'answered' ||
      q.reviewer_user_id !== scope.userId ||
      q.state !== 'in_review' ||
      q.task_reviewer !== q.reviewer_user_id ||
      q.current !== q.review_transition_id ||
      q.basis !== 'named_reviewer'
    )
      return null;
    return {
      path: reviewQuestionPath(scope.tenantId, q.task_id, q.id),
      companyName: q.company_name,
    };
  });
}

/**
 * ADR-0183: where a "Question returned" alert still points for its subscriber now, or null once
 * it is obsolete. Read as the subscriber (RLS as them). Current only while: the subscriber's role
 * may review; the question is still open and returned by its teammate (so not yet asked again of
 * someone else, withdrawn or ended), and was asked by them; the task is still in that very review
 * (its latest move into review is the one the question was asked in) with them as its named,
 * eligible reviewer; and the delivery's episode names this question's return. The question text
 * and the teammate's reason are not read.
 */
export async function reviewReturnAlert(
  db: Kysely<Schema>,
  scope: TenantScope,
  role: Role,
  d: { record_id: string; episode: string },
): Promise<{ path: string; companyName: string } | null> {
  if (!can(role, 'task.review')) return null;
  if (d.episode !== reviewQuestionEpisode('review_returned', d.record_id)) return null;
  return withTenantTx(db, scope, async (trx) => {
    const q = await trx
      .selectFrom('task_review_questions as q')
      .innerJoin('tasks as t', (j) =>
        j.onRef('t.tenant_id', '=', 'q.tenant_id').onRef('t.id', '=', 'q.task_id'),
      )
      .innerJoin('companies as c', (j) =>
        j.onRef('c.tenant_id', '=', 'q.tenant_id').onRef('c.id', '=', 'q.company_id'),
      )
      .select([
        'q.id',
        'q.task_id',
        'q.status',
        'q.reviewer_user_id',
        'q.review_transition_id',
        sql<boolean>`q.return_reason IS NOT NULL`.as('returned'),
        't.state',
        't.reviewer_user_id as task_reviewer',
        'c.name as company_name',
        reviewBasis('t', scope.userId).as('basis'),
        sql<string | null>`task_review_transition(q.tenant_id, q.task_id)`.as('current'),
      ])
      .where('q.id', '=', d.record_id)
      .executeTakeFirst();
    if (
      !q ||
      q.status !== 'open' ||
      !q.returned ||
      q.reviewer_user_id !== scope.userId ||
      q.state !== 'in_review' ||
      q.task_reviewer !== q.reviewer_user_id ||
      q.current !== q.review_transition_id ||
      q.basis !== 'named_reviewer'
    )
      return null;
    return {
      path: reviewQuestionPath(scope.tenantId, q.task_id, q.id),
      companyName: q.company_name,
    };
  });
}

/**
 * ADR-0178: whether the reviewer already marked this answer seen: their own committed mark for
 * this exact tenant, question and reader (read as them; RLS keeps it to their own marks). Only the
 * sender asks, right before a request: a mark suppresses every later attempt on any of their
 * devices. `reviewAnswerAlert` does not, so an alert already shown still opens its discussion.
 */
export async function reviewAnswerSeen(
  db: Kysely<Schema>,
  scope: TenantScope,
  questionId: string,
): Promise<boolean> {
  return withTenantTx(db, scope, async (trx) => {
    const r = await trx
      .selectFrom('task_review_answer_reads')
      .select('question_id')
      .where('tenant_id', '=', scope.tenantId)
      .where('question_id', '=', questionId)
      .where('user_id', '=', scope.userId)
      .executeTakeFirst();
    return r !== undefined;
  });
}
