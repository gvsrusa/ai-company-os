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
    // ADR-0178: a question its teammate returned is the reviewer's again (their review row).
    .where('q.return_reason', 'is', null)
    .where('t.state', '=', 'in_review')
    .whereRef('t.reviewer_user_id', '=', 'q.reviewer_user_id')
    .where(sql<boolean>`q.review_transition_id = task_review_transition(q.tenant_id, q.task_id)`);
  if (rid) q = q.where('q.id', '=', rid);
  if (where.companyId) q = q.where('q.company_id', '=', where.companyId);
  if (where.projectId) q = q.where('t.project_id', '=', where.projectId);
  return q.orderBy('q.created_at').orderBy('q.id').execute();
}

/** Roles that may be asked (and answer) a review question: people who write work (ADR-0163). */
export const REVIEW_TEAMMATE_ROLES: readonly string[] = ['owner', 'admin', 'member'];

/**
 * ADR-0172: why the teammate asked can no longer answer an open question, from their membership
 * now (none: they left), or null while they are an active owner, admin or member.
 */
export function reviewQuestionStranded(
  m: { role: string; state: string } | undefined | null,
): 'not_a_member' | 'suspended' | 'invited' | 'role_cannot_answer' | null {
  if (!m) return 'not_a_member';
  if (m.state === 'suspended') return 'suspended';
  if (m.state === 'invited') return 'invited';
  if (m.state !== 'active') return 'not_a_member';
  return REVIEW_TEAMMATE_ROLES.includes(m.role) ? null : 'role_cannot_answer';
}

export interface ReviewFollowUps {
  answers: {
    questionId: string;
    assigneeUserId: string;
    cited: 'run' | 'evidence';
    answeredAt: string;
  }[];
  needsAnotherTeammate: {
    questionId: string;
    assigneeUserId: string;
    /** ADR-0178: `returned`: the teammate returned it as the wrong person to ask. */
    reason: NonNullable<ReturnType<typeof reviewQuestionStranded>> | 'returned';
  }[];
}

/**
 * ADR-0172: for tasks `userId` reviews as their named reviewer, the questions of the review each
 * task is in now that need them: answers they have not marked seen, and open questions whose
 * teammate can no longer answer or (ADR-0178) returned them. Only questions `userId` asked, of the task's latest move into
 * review, while the task is in review with them as its reviewer; the caller decides the
 * reviewer's current authority (`reviewBasis`). Answer and question text are not read.
 */
export async function reviewFollowUps(
  trx: Trx,
  userId: string,
  taskIds: readonly string[],
): Promise<Map<string, ReviewFollowUps>> {
  const out = new Map<string, ReviewFollowUps>();
  if (taskIds.length === 0) return out;
  const rows = await trx
    .selectFrom('task_review_questions as q')
    .innerJoin('tasks as t', (j) =>
      j.onRef('t.tenant_id', '=', 'q.tenant_id').onRef('t.id', '=', 'q.task_id'),
    )
    .leftJoin('memberships as m', (j) =>
      j.onRef('m.tenant_id', '=', 'q.tenant_id').onRef('m.user_id', '=', 'q.assignee_user_id'),
    )
    .select([
      'q.id',
      'q.task_id',
      'q.status',
      'q.assignee_user_id',
      'q.run_id',
      'q.answered_at',
      sql<boolean>`q.return_reason IS NOT NULL`.as('returned'),
      'm.role',
      'm.state',
    ])
    .where('q.task_id', 'in', taskIds)
    .where('q.reviewer_user_id', '=', userId)
    .where('t.state', '=', 'in_review')
    .where('t.reviewer_user_id', '=', userId)
    .where(sql<boolean>`q.review_transition_id = task_review_transition(q.tenant_id, q.task_id)`)
    .where((eb) =>
      eb.or([
        eb('q.status', '=', 'open'),
        eb.and([
          eb('q.status', '=', 'answered'),
          eb.not(
            eb.exists(
              eb
                .selectFrom('task_review_answer_reads as r')
                .select('r.question_id')
                .whereRef('r.tenant_id', '=', 'q.tenant_id')
                .whereRef('r.question_id', '=', 'q.id')
                .where('r.user_id', '=', userId),
            ),
          ),
        ]),
      ]),
    )
    .orderBy('q.created_at')
    .orderBy('q.id')
    .execute();
  const of = (taskId: string) => {
    let f = out.get(taskId);
    if (!f) out.set(taskId, (f = { answers: [], needsAnotherTeammate: [] }));
    return f;
  };
  for (const r of rows) {
    if (r.status === 'answered' && r.answered_at)
      of(r.task_id).answers.push({
        questionId: r.id,
        assigneeUserId: r.assignee_user_id,
        cited: r.run_id ? 'run' : 'evidence',
        answeredAt: r.answered_at.toISOString(),
      });
    else if (r.status === 'open') {
      // ADR-0178: returned by its teammate (the reason stays on the task page), or stranded.
      const reason = r.returned
        ? ('returned' as const)
        : reviewQuestionStranded(r.role && r.state ? { role: r.role, state: r.state } : null);
      if (reason)
        of(r.task_id).needsAnotherTeammate.push({
          questionId: r.id,
          assigneeUserId: r.assignee_user_id,
          reason,
        });
    }
  }
  return out;
}
