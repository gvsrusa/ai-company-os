import type { Transaction } from 'kysely';
import type { DB as Schema } from '@aicos/database';
import { ineligibility, ineligibilityText, type QueueScope } from '../common/review-authority.js';

type Trx = Transaction<Schema>;

/** Why the person a failed or blocked task waits for cannot act on it (ADR-0098). */
export type StrandedReason = 'not_a_member' | 'suspended' | 'invited' | 'role_cannot_review';

/**
 * Who acts on a failed or blocked task (ADR-0098): the responsible person (the latest run's
 * initiator or the task's creator; the human who blocked it or, for a nonhuman blocker, the
 * creator) while they are an active member whose role holds `task.review`, the authority a
 * retry or unblock needs (POST /tasks/:id/transitions). Otherwise the item falls to owners and
 * admins, naming that person and why. Derived from current membership on every read: nothing is
 * stored, and reinstating the person routes it back to them.
 */
export interface FollowUp {
  responsible: string;
  /** Null: the responsible person acts. Otherwise why it fell to owners and admins. */
  stranded: StrandedReason | null;
  /** The reason in words ("is suspended"), empty when they act. */
  strandedText: string;
}

async function memberships(trx: Trx, userIds: string[]) {
  const ids = [...new Set(userIds)];
  if (!ids.length) return new Map<string, { role: string; state: string }>();
  const rows = await trx
    .selectFrom('memberships')
    .select(['user_id', 'role', 'state'])
    .where('user_id', 'in', ids)
    .execute();
  return new Map(rows.map((m) => [m.user_id, { role: m.role, state: m.state }]));
}

function followUp(responsible: string, m: { role: string; state: string } | undefined): FollowUp {
  const why = ineligibility(m);
  // The service principal never decides anything; for routing it is not a member.
  const stranded = why === 'service_principal' ? 'not_a_member' : why;
  return {
    responsible,
    stranded,
    strandedText: stranded ? ineligibilityText(stranded, m?.role) : '',
  };
}

/**
 * Whether `userId` (with `callerRole`) receives the item: the responsible person while they may
 * act, otherwise owners and admins. Receiving it grants nothing: the retry, cancel or unblock is
 * authorized by its own endpoint.
 */
export const receivesFollowUp = (f: FollowUp, userId: string, callerRole: string) =>
  f.stranded === null ? f.responsible === userId : callerRole === 'owner' || callerRole === 'admin';

/**
 * Failed tasks with their latest run (newest `created_at`, ties broken by the larger run id, so
 * two equally timed runs always resolve to the same one) and who acts on each. A task with no run
 * waits for its creator. RLS applies.
 */
export async function failedTasks(trx: Trx, opts: QueueScope = {}) {
  let q = trx
    .selectFrom('tasks as t')
    .leftJoin(
      (eb) =>
        eb
          .selectFrom('agent_runs')
          .distinctOn('task_id')
          .select(['task_id', 'id', 'failure_reason', 'ended_at', 'initiated_by'])
          .orderBy('task_id')
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .as('r'),
      (join) => join.onRef('r.task_id', '=', 't.id'),
    )
    .select([
      't.id',
      't.company_id',
      't.project_id',
      't.title',
      't.created_by',
      't.updated_at',
      'r.id as run_id',
      'r.failure_reason',
      'r.ended_at',
      'r.initiated_by',
    ])
    .where('t.state', '=', 'failed');
  if (opts.taskId) q = q.where('t.id', '=', opts.taskId);
  if (opts.companyId) q = q.where('t.company_id', '=', opts.companyId);
  if (opts.projectId) q = q.where('t.project_id', '=', opts.projectId);
  const rows = await q.orderBy('t.id').execute();
  const m = await memberships(
    trx,
    rows.map((r) => r.initiated_by ?? r.created_by),
  );
  return rows.map((r) => {
    const responsible = r.initiated_by ?? r.created_by;
    return {
      ...r,
      as: (r.run_id && r.initiated_by ? 'run_initiator' : 'task_creator') as
        'run_initiator' | 'task_creator',
      followUp: followUp(responsible, m.get(responsible)),
    };
  });
}

/**
 * Blocked tasks with the transition that blocked them (the newest into `blocked`, ties broken by
 * the larger transition id) and who acts on each: the human who blocked it, or for an agent or
 * system transition the task's creator. RLS applies.
 */
export async function blockedTasks(trx: Trx, opts: QueueScope = {}) {
  let q = trx
    .selectFrom('task_transitions as x')
    .innerJoin('tasks as t', 't.id', 'x.task_id')
    .distinctOn('x.task_id')
    .select([
      't.id',
      't.company_id',
      't.project_id',
      't.title',
      't.created_by',
      'x.id as transition_id',
      'x.reason',
      'x.actor_type',
      'x.actor_id',
      'x.created_at',
    ])
    .where('t.state', '=', 'blocked')
    .where('x.to_state', '=', 'blocked');
  if (opts.taskId) q = q.where('t.id', '=', opts.taskId);
  if (opts.companyId) q = q.where('t.company_id', '=', opts.companyId);
  if (opts.projectId) q = q.where('t.project_id', '=', opts.projectId);
  const rows = await q
    .orderBy('x.task_id')
    .orderBy('x.created_at', 'desc')
    .orderBy('x.id', 'desc')
    .execute();
  const who = (r: (typeof rows)[number]) => (r.actor_type === 'human' ? r.actor_id : r.created_by);
  const m = await memberships(trx, rows.map(who));
  return rows.map((r) => ({
    ...r,
    as: (r.actor_type === 'human' ? 'blocker' : 'task_creator') as 'blocker' | 'task_creator',
    followUp: followUp(who(r), m.get(who(r))),
  }));
}

/**
 * The push episode a failed or blocked task's queue item stands for now (ADR-0058 planner,
 * apps/worker push-plan): the newest transition into the task's current state, or its version
 * when it has none. A delivery planned for an earlier episode (the task was retried and failed
 * again, or unblocked and blocked again) is obsolete.
 */
export async function taskStateEpisode(trx: Trx, taskId: string): Promise<string | null> {
  const t = await trx
    .selectFrom('tasks')
    .select(['id', 'state', 'version'])
    .where('id', '=', taskId)
    .executeTakeFirst();
  if (!t) return null;
  const x = await trx
    .selectFrom('task_transitions')
    .select('id')
    .where('task_id', '=', t.id)
    .where('to_state', '=', t.state)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  return `task:${t.id}:${x ? x.id : `v${t.version}`}`;
}
