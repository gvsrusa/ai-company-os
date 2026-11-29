import { sql, type RawBuilder, type Transaction } from 'kysely';
import { can } from '@aicos/authz';
import { DomainError } from '@aicos/domain';
import type { DB } from '@aicos/database';

type Trx = Transaction<DB>;
/** ADR-0138: one record, and the company and project a work-queue read is narrowed to. */
export interface QueueScope {
  taskId?: string | undefined;
  companyId?: string | undefined;
  projectId?: string | undefined;
}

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
export function reviewBasis(
  alias: string,
  user: string | RawBuilder<string>,
): RawBuilder<ReviewBasis | null> {
  const t = (c: string) => sql.ref(`${alias}.${c}`);
  const roles = [...REVIEW_ROLES];
  // A user id, or a column of the enclosing query (`eligibleReviewers`).
  const userId = typeof user === 'string' ? sql`${user}::uuid` : user;
  return sql<ReviewBasis | null>`(CASE
    WHEN NOT EXISTS (SELECT 1 FROM memberships rm
                      WHERE rm.tenant_id = ${t('tenant_id')} AND rm.user_id = ${userId}
                        AND rm.state = 'active' AND rm.role = ANY(${roles}::text[])) THEN NULL
    WHEN ${t('reviewer_user_id')} IS NOT NULL THEN
      CASE WHEN ${t('reviewer_user_id')} = ${userId} THEN 'named_reviewer' END
    WHEN ${t('created_by')} IS DISTINCT FROM ${userId} THEN 'reviewer'
    WHEN NOT EXISTS (SELECT 1 FROM memberships ro
                      WHERE ro.tenant_id = ${t('tenant_id')} AND ro.user_id <> ${userId}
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

// ------------------------------------------------------------------ reviewer eligibility (ADR-0094)
export type ReviewerIneligibleReason =
  'not_a_member' | 'suspended' | 'invited' | 'role_cannot_review' | 'service_principal';

/**
 * Why `m` (a membership row, or none) cannot decide a review, or null when it can: an active
 * member whose role is in REVIEW_ROLES. The same role set the review decision checks, so an
 * assignment that passes is one its reviewer can act on.
 */
export function ineligibility(
  m: { role: string; state: string } | undefined | null,
): ReviewerIneligibleReason | null {
  if (!m) return 'not_a_member';
  if (m.role === 'service') return 'service_principal';
  if (m.state === 'suspended') return 'suspended';
  if (m.state !== 'active') return 'invited';
  return (REVIEW_ROLES as readonly string[]).includes(m.role) ? null : 'role_cannot_review';
}

/** The reason in words; `role` is the membership's role where it has one. */
export function ineligibilityText(reason: ReviewerIneligibleReason, role?: string | null): string {
  switch (reason) {
    case 'not_a_member':
      return 'is not a member of this organization';
    case 'suspended':
      return 'is suspended';
    case 'invited':
      return 'has not joined yet';
    case 'role_cannot_review':
      return `is ${role === 'auditor' ? 'an auditor' : `a${role ? ` ${role}` : ''}`}, a role that cannot accept or send back work`;
    case 'service_principal':
      return 'is the service principal, not a person';
  }
}

/**
 * A named reviewer must be able to decide the review (ADR-0094): an active member of this tenant
 * whose role holds `task.review`. RLS limits `memberships` to the current tenant, so another
 * tenant's user is simply "not a member". Answered as a validation error on `path`.
 */
export async function assertEligibleReviewer(
  trx: Trx,
  userId: string,
  path: string,
): Promise<void> {
  const m = await trx
    .selectFrom('memberships')
    .select(['role', 'state'])
    .where('user_id', '=', userId)
    .executeTakeFirst();
  const reason = ineligibility(m);
  if (!reason) return;
  // Another tenant's user and the service principal both read as "not a member here".
  const shown = reason === 'service_principal' ? 'not_a_member' : reason;
  const text = ineligibilityText(shown, m?.role);
  throw new DomainError(
    'validation_failed',
    `${path} must be an active member who may review work; this person ${text}.`,
    { errors: [{ path, message: text }] },
  );
}

/** Open tasks whose named reviewer cannot decide their review, with why (RLS applies). */
export async function unavailableReviewers(trx: Trx, opts: QueueScope = {}) {
  let q = trx
    .selectFrom('tasks as t')
    .leftJoin('memberships as m', (j) =>
      j.onRef('m.tenant_id', '=', 't.tenant_id').onRef('m.user_id', '=', 't.reviewer_user_id'),
    )
    .select([
      't.id',
      't.company_id',
      't.project_id',
      't.title',
      't.state',
      't.version',
      't.reviewer_user_id',
      't.updated_at',
      'm.role',
      'm.state as membership_state',
    ])
    .where('t.reviewer_user_id', 'is not', null)
    .where('t.state', 'not in', ['accepted', 'cancelled'])
    .where((eb) =>
      eb.or([
        eb('m.user_id', 'is', null),
        eb('m.state', '<>', 'active'),
        eb('m.role', 'not in', [...REVIEW_ROLES]),
      ]),
    );
  if (opts.taskId) q = q.where('t.id', '=', opts.taskId);
  if (opts.companyId) q = q.where('t.company_id', '=', opts.companyId);
  if (opts.projectId) q = q.where('t.project_id', '=', opts.projectId);
  const rows = await q.orderBy('t.updated_at').orderBy('t.id').execute();
  return rows.map((r) => {
    const reason =
      ineligibility(r.role ? { role: r.role, state: r.membership_state ?? 'active' } : null) ??
      'not_a_member';
    return { ...r, reason, detail: ineligibilityText(reason, r.role) };
  });
}

/**
 * Everyone who may accept or send back `taskId` under the one review rule (`reviewBasis`), by
 * user id. Empty when the task names a reviewer who cannot decide it.
 */
export async function eligibleReviewers(trx: Trx, taskId: string): Promise<string[]> {
  const rows = await trx
    .selectFrom('tasks as t')
    .innerJoin('memberships as m', 'm.tenant_id', 't.tenant_id')
    .select('m.user_id')
    .where('t.id', '=', taskId)
    .where('m.state', '=', 'active')
    .where(sql<boolean>`${reviewBasis('t', sql<string>`m.user_id`)} IS NOT NULL`)
    .orderBy('m.joined_at')
    .orderBy('m.user_id')
    .execute();
  return rows.map((r) => r.user_id);
}
