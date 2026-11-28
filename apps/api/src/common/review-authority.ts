import { sql, type RawBuilder, type Transaction } from 'kysely';
import { can } from '@aicos/authz';
import { DomainError } from '@aicos/domain';
import type { DB } from '@aicos/database';

type Trx = Transaction<DB>;

/** Membership roles whose holders may review agent work (`task.review` in the role matrix). */
export const REVIEW_ROLES = (['owner', 'admin', 'member', 'auditor'] as const).filter((r) =>
  can(r, 'task.review'),
);

/**
 * Why a person may accept or rework a task in review (ADR-0061):
 * - `named_reviewer`: the task names them as its reviewer;
 * - `reviewer`: no reviewer is named and they did not create the task;
 * - `sole_reviewer`: no reviewer is named, they created the task, and no other active member
 *   may review work — the one-person organization (a founder who applied a plan created every
 *   task in it).
 */
export type ReviewBasis = 'named_reviewer' | 'reviewer' | 'sole_reviewer';

/**
 * THE task-review eligibility rule (ADR-0061; WORK-002), as one SQL expression over a `tasks` row
 * aliased `alias`: the basis on which `userId` may accept or rework it, or NULL when they may
 * not. The person must be an active member whose role holds `task.review` (an auditor never
 * may). A named reviewer is the only one who may; otherwise any such member except the task's
 * creator, and the creator only while nobody else could. The moment a second eligible member is
 * active, the creator is excluded again. The task's state is the caller's concern (in_review).
 *
 * Used by the acceptance and rework checks, the work queue (and so browser push, which sends
 * only what the subscriber's own queue shows), the approval center and the project dashboard.
 */
export function reviewBasis(alias: string, userId: string): RawBuilder<ReviewBasis | null> {
  const t = (c: string) => sql.ref(`${alias}.${c}`);
  const roles = [...REVIEW_ROLES];
  return sql<ReviewBasis | null>`(CASE
    WHEN NOT EXISTS (SELECT 1 FROM memberships rm
                      WHERE rm.tenant_id = ${t('tenant_id')} AND rm.user_id = ${userId}::uuid
                        AND rm.state = 'active' AND rm.role = ANY(${roles}::text[])) THEN NULL
    WHEN ${t('reviewer_user_id')} IS NOT NULL THEN
      CASE WHEN ${t('reviewer_user_id')} = ${userId}::uuid THEN 'named_reviewer' END
    WHEN ${t('created_by')} IS DISTINCT FROM ${userId}::uuid THEN 'reviewer'
    WHEN NOT EXISTS (SELECT 1 FROM memberships ro
                      WHERE ro.tenant_id = ${t('tenant_id')} AND ro.user_id <> ${userId}::uuid
                        AND ro.state = 'active' AND ro.role = ANY(${roles}::text[])) THEN 'sole_reviewer'
  END)`;
}

/** The review basis of `userId` for one task (RLS applies: an invisible task is null). */
export async function taskReviewBasis(
  trx: Trx,
  taskId: string,
  userId: string,
): Promise<ReviewBasis | null> {
  const row = await trx
    .selectFrom('tasks as t')
    .select(reviewBasis('t', userId).as('basis'))
    .where('t.id', '=', taskId)
    .executeTakeFirst();
  return row?.basis ?? null;
}

/** 403 unless `userId` may accept or rework the task; returns the basis to record. */
export async function assertMayReview(
  trx: Trx,
  task: { id: string; reviewer_user_id: string | null; created_by: string },
  userId: string,
  verb: 'accept' | 'send back',
): Promise<ReviewBasis> {
  const basis = await taskReviewBasis(trx, task.id, userId);
  if (basis) return basis;
  throw new DomainError(
    'forbidden',
    task.reviewer_user_id
      ? `Only the assigned reviewer can ${verb} this task (WORK-002).`
      : task.created_by === userId
        ? `You created this task, so another member who may review work must ${verb} it (WORK-002).`
        : `You cannot ${verb} this task.`,
  );
}
