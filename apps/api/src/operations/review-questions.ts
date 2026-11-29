import { sql, type Transaction } from 'kysely';
import type { DB as Schema } from '@aicos/database';

type Trx = Transaction<Schema>;

/**
 * ADR-0163: the open review questions asked of `userId`, for the work queue: one row per open
 * question whose task is still in that very review with that reviewer (the database ends a
 * question when its review ends or changes hands; the join re-states it). `rid` narrows to one
 * question (the one-record lookup); `companyId` and `projectId` filter in the query. Read under
 * the caller's RLS. The question text is not read: it stays on the task page.
 */
export async function openReviewQuestions(
  trx: Trx,
  userId: string,
  rid: string | undefined,
  where: { companyId?: string | undefined; projectId?: string | undefined },
) {
  let q = trx
    .selectFrom('task_review_questions as q')
    .innerJoin('tasks as t', (j) =>
      j.onRef('t.tenant_id', '=', 'q.tenant_id').onRef('t.id', '=', 'q.task_id'),
    )
    .select([
      'q.id',
      'q.company_id',
      'q.task_id',
      'q.run_id',
      'q.evidence_id',
      'q.reviewer_user_id',
      'q.created_at',
      't.title',
      't.project_id',
      sql<string | null>`(SELECT m.display_name FROM auth.tenant_members() m
                           WHERE m.user_id = q.reviewer_user_id)`.as('reviewer_name'),
    ])
    .where('q.status', '=', 'open')
    .where('q.assignee_user_id', '=', userId)
    .where('t.state', '=', 'in_review')
    .whereRef('t.reviewer_user_id', '=', 'q.reviewer_user_id')
    .where(sql<boolean>`q.review_transition_id = task_review_transition(q.tenant_id, q.task_id)`);
  if (rid) q = q.where('q.id', '=', rid);
  if (where.companyId) q = q.where('q.company_id', '=', where.companyId);
  if (where.projectId) q = q.where('t.project_id', '=', where.projectId);
  return q.orderBy('q.created_at').orderBy('q.id').execute();
}
